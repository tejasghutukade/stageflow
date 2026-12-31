import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { scriptedFakeAgent } from "../../src/agent/fakeAgent.js";
import { MemoryAgentStore } from "../../src/agents/memoryStore.js";
import { MemoryArtifactStore } from "../../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../../src/blobs/memoryBlobStore.js";
import { MemoryRevisionStore } from "../../src/catalog/memoryRevisionStore.js";
import { MemoryRunEventStore } from "../../src/engine/memoryRunEventStore.js";
import { createHost, type CreateHostOptions, type HostStores, type OwnerResolver, type StageflowHost } from "../../src/host/index.js";
import { MemoryInboundEventStore } from "../../src/inbound/inboundEventStore.js";
import type { ModelAccess } from "../../src/models/modelAccess.js";
import { ownerScope, type OwnerScope } from "../../src/owner/ownerScope.js";
import { MemoryRunStore } from "../../src/runstore/memoryRunStore.js";
import { MemoryTimerStore } from "../../src/timers/memoryTimerStore.js";

/** An embedded Host serving several owners, on in-memory stores, for the multi-owner tests. */

export const PROVIDER = "faux-embedded";
export const MODEL = "agent-model";
export const OWNER_HEADER = "x-test-owner";
export const VISITOR = "visitor_aaaaaaaaaaaa";
export const HOST_OWNER = ownerScope("host");
export const ALICE = ownerScope("alice");
export const BOB = ownerScope("bob");

/** Cleanups run after each test, last registered first. The test file calls `runCleanups` in `afterEach`. */
const cleanups: Array<() => Promise<void>> = [];

export function onCleanup(cleanup: () => Promise<void>): void {
  cleanups.push(cleanup);
}

export async function runCleanups(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  onCleanup(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A writable project with an `agents/` folder, by its real path (registered roots are stored resolved). */
export async function project(prefix: string): Promise<string> {
  const root = await realpath(await scratch(prefix));
  await mkdir(path.join(root, "agents"));
  return root;
}

/** Model access an embedding Host might give, served by a scripted fake: every call answers "hello back". */
export function stubModelAccess(callsFirst?: string): ModelAccess {
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
  const answers = Array.from({ length: 40 }, () => fauxAssistantMessage("hello back"));
  if (callsFirst !== undefined) answers.unshift(fauxAssistantMessage([fauxToolCall(callsFirst, {})], { stopReason: "toolUse" }));
  faux.setResponses(answers);
  return {
    async openModelRuntime() {
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerProvider(PROVIDER, {
        api: faux.api,
        streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
        baseUrl: "http://localhost:0",
        apiKey: "test",
        models: [
          {
            id: MODEL,
            name: MODEL,
            contextWindow: 100_000,
            maxTokens: 1000,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      });
      return runtime;
    },
  };
}

export function memoryStores(workspaceRoot: string, agents: MemoryAgentStore, timers: MemoryTimerStore): HostStores {
  const revisions = new MemoryRevisionStore(async (owner, projectKey, agentId, revision) =>
    (await agents.getRevision(owner, projectKey, agentId, revision)) !== undefined,
  );
  const run = new MemoryRunStore({ workspaceRoot, revisions });
  return {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions: run.revisions,
    timers,
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
    agents,
  };
}

/** A strict resolver: Host work is the "host" owner, a request names its owner or is refused. */
export const resolveOwner: OwnerResolver = ({ surface, request }) => {
  if (surface === "system") return HOST_OWNER;
  const id = request?.headers[OWNER_HEADER];
  return typeof id === "string" ? ownerScope(id) : undefined;
};

export async function startHost(
  rootDir: string,
  agents: MemoryAgentStore,
  timers: MemoryTimerStore,
  options: Partial<CreateHostOptions> = {},
): Promise<StageflowHost> {
  const host = await createHost({
    rootDir,
    cwd: rootDir,
    listen: { port: 0 },
    uiDistDir: path.join(rootDir, "no-ui"),
    agent: scriptedFakeAgent([]),
    blobs: new MemoryBlobStore(),
    stores: memoryStores(await scratch("sf-agent-roots-ws-"), agents, timers),
    modelAccess: stubModelAccess(),
    ...options,
  });
  onCleanup(() => host.close());
  return host;
}

export type Caller = (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, any> }>;

/** Calls the Host's API as `owner` (no owner header when undefined). */
export function caller(host: StageflowHost, owner?: OwnerScope): Caller {
  return async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${host.url}${route}`, {
      method,
      // Same-origin, as the console sends: routes that change Host state (memories, browser logins) need it.
      headers: { "content-type": "application/json", origin: host.url, ...(owner !== undefined ? { [OWNER_HEADER]: owner.id } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : {}) as Record<string, any> };
  };
}

/** Calls one `/mcp` tool as `owner`; returns the tool's parsed JSON payload and whether it is an error. */
export async function mcpAs(host: StageflowHost, owner: OwnerScope, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; payload: any }> {
  const response = await fetch(`${host.mcpUrl}?toolsets=all`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", [OWNER_HEADER]: owner.id },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const line = text.split("\n").find((entry) => entry.startsWith("data: "));
  if (!line) throw new Error(`no MCP data (${response.status}): ${text.slice(0, 200)}`);
  const raw = JSON.parse(line.slice("data: ".length)) as { result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> } };
  const body = raw.result?.content?.find((part) => part.type === "text")?.text;
  let payload: unknown = body;
  try {
    payload = body === undefined ? null : JSON.parse(body);
  } catch {
    // plain text
  }
  return { isError: raw.result?.isError === true, payload };
}

/** A visitor of the public chat: no owner header, no token. The slug is the credential. */
export function visitor(host: StageflowHost) {
  return async (slug: string, suffix: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await fetch(`${host.url}/api/public/chat/${slug}${suffix}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", "x-visitor-id": VISITOR },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: response.status, text: await response.text() };
  };
}

export function agentDefinition(owner: OwnerScope | undefined, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "helper",
    name: `Helper of ${owner?.id ?? "local"}`,
    instructions: "Answer briefly.",
    model: { id: `${PROVIDER}/${MODEL}` },
    ...overrides,
  };
}

/** Registers `root` for `owner` and creates an enabled agent there; returns its web chat slug. */
export async function ownerAgent(
  host: StageflowHost,
  owner: OwnerScope | undefined,
  root: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const call = caller(host, owner);
  expect((await call("POST", "/api/projects", { project_root: root })).status).toBe(200);
  const query = `?project_root=${encodeURIComponent(root)}`;
  const created = await call("POST", `/api/agents${query}`, { definition: agentDefinition(owner, overrides) });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = (overrides.id as string | undefined) ?? "helper";
  expect((await call("POST", `/api/agents/${id}/enable${query}`)).status).toBe(200);
  return created.body.definition.web_chat.slug as string;
}

export async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
