import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { MemoryRevisionStore } from "../src/catalog/memoryRevisionStore.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type HostStores, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import type { ModelAccess, OpenModelRuntimeInput } from "../src/models/modelAccess.js";
import { agentProjectKey } from "../src/agents/store.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { sfOwnedAuthPath } from "../src/runtime/credentialBinding.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";

const MODEL_REF = "openrouter/openai/gpt-4o-mini";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The model Pi falls back to for this provider when a session's model is never set. */
const PI_DEFAULT_MODEL = "moonshotai/kimi-k2.6";

/**
 * Model access an embedding Host might give: its own runtime and credentials (no auth.json in the credential home)
 * and an allowlist checked on every model call. A call outside the allowlist is refused the way a provider refuses
 * one: the stream ends in an error. Both models are served by a scripted fake, so nothing reaches the network.
 */
async function allowlistModelAccess(allowed: string[]) {
  const home = await scratch("sf-agent-model-access-home-");
  const faux = createFauxCore({ models: [{ id: "unused" }] });
  const model = (id: string) => ({
    id,
    name: id,
    contextWindow: 100_000,
    maxTokens: 1000,
    input: ["text" as const],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const seen: string[] = [];
  const reply = (_context: unknown, _options: unknown, _state: unknown, model: { provider: string; id: string }) => {
    const ref = `${model.provider}/${model.id}`;
    if (!allowed.includes(ref)) throw new Error(`model ${ref} is not allowed`);
    return fauxAssistantMessage("hello back");
  };
  faux.setResponses(Array.from({ length: 20 }, () => reply));
  const opened: OpenModelRuntimeInput[] = [];
  const modelAccess: ModelAccess = {
    async openModelRuntime(input) {
      opened.push(input);
      const runtime = await ModelRuntime.create({
        authPath: path.join(home, "auth.json"),
        modelsPath: path.join(home, "models.json"),
        refreshOnCreate: false,
      });
      runtime.registerProvider("openrouter", {
        api: faux.api,
        baseUrl: "http://localhost:0",
        apiKey: "embedded-host-key",
        models: [model("openai/gpt-4o-mini"), model(PI_DEFAULT_MODEL)],
        streamSimple: (model, context, options) => {
          seen.push(`${model.provider}/${model.id}`);
          return faux.streamSimple(model, context, options);
        },
      });
      return runtime;
    },
  };
  return { modelAccess, seen, opened };
}

function memoryStores(workspaceRoot: string, agents: MemoryAgentStore): HostStores {
  const revisions = new MemoryRevisionStore(async (owner, projectKey, agentId, revision) =>
    (await agents.getRevision(owner, projectKey, agentId, revision)) !== undefined,
  );
  const run = new MemoryRunStore({ workspaceRoot, revisions });
  return {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions: run.revisions,
    timers: new MemoryTimerStore(),
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
    agents,
  };
}

async function startHost(modelAccess: ModelAccess | undefined, agents: MemoryAgentStore): Promise<{ host: StageflowHost; rootDir: string }> {
  const rootDir = await realpath(await scratch("sf-agent-model-access-"));
  await mkdir(path.join(rootDir, "agents"));
  const host = await createHost({
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
    agent: scriptedFakeAgent([]),
    blobs: new MemoryBlobStore(),
    stores: memoryStores(await scratch("sf-agent-model-access-ws-"), agents),
    ...(modelAccess !== undefined ? { modelAccess } : {}),
  });
  cleanups.push(() => host.close());
  return { host, rootDir };
}

function caller(host: StageflowHost) {
  return async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${host.url}${route}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : {}) as Record<string, any> };
  };
}

async function enabledAgent({ host }: { host: StageflowHost }, modelId: string) {
  const call = caller(host);
  const created = await call("POST", "/api/agents", {
    definition: { id: "helper", name: "Helper", instructions: "Answer briefly.", model: { backend: "pi", id: modelId } },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await call("POST", "/api/agents/helper/enable")).status).toBe(200);
  return call;
}

describe("an embedded Host's agents on injected model access", () => {
  it("chats with no auth.json, sending exactly the agent's model id to the injected ModelAccess", async () => {
    expect(existsSync(sfOwnedAuthPath())).toBe(false);
    const access = await allowlistModelAccess([MODEL_REF]);
    const agents = new MemoryAgentStore();
    const call = await enabledAgent(await startHost(access.modelAccess, agents), MODEL_REF);

    const chat = await call("POST", "/api/agents/helper/chat", { message: "hi" });
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(chat.body.messages.map((message: { text: string }) => message.text)).toEqual(["hi", "hello back"]);
    expect(access.seen).toEqual([MODEL_REF]);
  });

  it("attributes an agent turn's model runtime to its session (#272)", async () => {
    const access = await allowlistModelAccess([MODEL_REF]);
    const call = await enabledAgent(await startHost(access.modelAccess, new MemoryAgentStore()), MODEL_REF);
    const chat = await call("POST", "/api/agents/helper/chat", { message: "hi" });
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    const sessionId = chat.body.session.id as string;
    const turns = access.opened.filter((input) => input.purpose !== "catalog");
    expect(turns.length).toBeGreaterThan(0);
    expect(turns.every((input) => input.attribution?.sessionId === sessionId)).toBe(true);
  });

  it("fails the turn with the ModelAccess reason when the model call is refused", async () => {
    const access = await allowlistModelAccess([]);
    const agents = new MemoryAgentStore();

    const started = await startHost(access.modelAccess, agents);
    const call = await enabledAgent(started, MODEL_REF);

    const chat = await call("POST", "/api/agents/helper/chat", { message: "hi" });
    expect(access.seen).toEqual([MODEL_REF]);
    expect(chat.status).toBe(400);
    expect(chat.body).toMatchObject({ code: "agent.backend_unavailable" });
    expect(chat.body.message).toContain(`model ${MODEL_REF} is not allowed`);
    const { sessions } = await agents.listSessions(LOCAL_OWNER, agentProjectKey(started.rootDir), "helper", { limit: 10 });
    expect(sessions).toHaveLength(1);
    const turns = await agents.listTurns(LOCAL_OWNER, sessions[0]!.id);
    expect(turns.map((turn) => [turn.status, turn.errorCode])).toEqual([["failed", "agent.backend_unavailable"]]);
    // The reason is kept on the turn, beside its code.
    expect(turns[0]!.errorMessage).toContain(`model ${MODEL_REF} is not allowed`);
  });

  it("refuses an agent model the injected ModelAccess does not know with model_not_found", async () => {
    const access = await allowlistModelAccess([MODEL_REF]);
    const call = await enabledAgent(await startHost(access.modelAccess, new MemoryAgentStore()), "nowhere/no-such-model");

    const chat = await call("POST", "/api/agents/helper/chat", { message: "hi" });
    expect(chat.status).toBe(422);
    expect(chat.body).toMatchObject({
      code: "agent.model_not_found",
      issues: [expect.objectContaining({ path: "model.id", code: "model_not_found" })],
    });
    expect(access.seen).toEqual([]);
  });

  it("keeps the auth.json check for the local default model access", async () => {
    expect(existsSync(sfOwnedAuthPath())).toBe(false);
    const call = await enabledAgent(await startHost(undefined, new MemoryAgentStore()), MODEL_REF);

    const chat = await call("POST", "/api/agents/helper/chat", { message: "hi" });
    expect(chat).toEqual({
      status: 400,
      body: {
        code: "agent.backend_unavailable",
        message: "Provider auth is not configured. Add credentials in Providers, then retry.",
      },
    });
  });
});
