import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent/piSettings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/piSettings.js")>();
  return {
    ...actual,
    createPiSettingsManager: () =>
      SettingsManager.inMemory({
        compaction: { enabled: true },
        retry: { ...actual.PROVIDER_RETRY, baseDelayMs: 100, provider: { ...actual.PROVIDER_RETRY.provider } },
      }),
  };
});

import { openSessionStep } from "../src/agent/sessionStep.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRefusingToolExecutor } from "../src/toolExecutor/refusing.js";

const PROVIDER = "fixture";
const MODEL = "fixture-model";
const KEY = "opaque-fixture-credential-0001";
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type Handler = (request: IncomingMessage, response: ServerResponse, count: number) => void;

async function serve(handler: Handler) {
  let count = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => handler(request, response, request.method === "POST" ? ++count : 0));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, requests: () => count };
}

const fail = (status: number, body: unknown, headers: Record<string, string> = {}): Handler => (_request, response) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

const chunk = (choice: unknown, usage?: unknown) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [choice], ...(usage ? { usage } : {}) })}\n\n`;

const succeed: Handler = (_request, response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(chunk({ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }));
  response.write(chunk({ index: 0, delta: {}, finish_reason: "stop" }));
  response.end("data: [DONE]\n\n");
};

async function run(origin: string, api = "openai-completions", key = KEY) {
  const root = await mkdtemp(path.join(tmpdir(), "sf-provider-failure-"));
  dirs.push(root);
  const modelAccess: ModelAccess = {
    async openModelRuntime() {
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerProvider(PROVIDER, {
        api,
        baseUrl: `${origin}/v1`,
        apiKey: key,
        models: [{ id: MODEL, name: MODEL, contextWindow: 100_000, maxTokens: 1000, input: ["text"], reasoning: false, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
      });
      return runtime;
    },
  };
  const sessionManager = SessionManager.create(root, path.join(root, "sessions"));
  const opened = await openSessionStep({
    owner: LOCAL_OWNER,
    purpose: "stage",
    modelAccess,
    modelRef: `${PROVIDER}/${MODEL}`,
    cwd: root,
    agentDir: path.join(root, "agent"),
    sessionManager,
    systemPrompt: "You are a test session.",
    context: { workingState: false },
    tools: () => ({ names: [], custom: [], builtins: { executor: createRefusingToolExecutor({ owner: LOCAL_OWNER, id: "provider-failure", root, reason: "no tools" }) } }),
  });
  if (!opened.ok) throw new Error(opened.failure.message);
  const { step } = opened;
  await step.run({ prompt: "hello" });
  const failure = step.providerFailure();
  const messages = JSON.stringify(step.session.messages);
  const file = sessionManager.getSessionFile();
  const stored = file ? await readFile(file, "utf8").catch(() => "") : "";
  await step.shutdown();
  return { failure, messages, stored };
}

describe("provider failures over HTTP", () => {
  it.each([
    [404, "model_not_found", "model_not_found", 1, 0],
    [401, "invalid_api_key", "auth", 1, 0],
    [429, "rate_limit_exceeded", "rate_limit", 4, 3],
    [503, "server_error", "provider_5xx", 4, 3],
  ])("classifies a %i and applies the retry policy", async (status, code, errorClass, requests, retries) => {
    const fixture = await serve(fail(status, { error: { message: "refused", code } }, { "x-request-id": "req-123" }));
    const { failure } = await run(fixture.origin);
    expect(failure?.detail).toEqual({
      class: errorClass,
      status,
      code,
      request_id: "req-123",
      provider: PROVIDER,
      model: MODEL,
      retries_used: retries,
      zero_usage: true,
    });
    expect(fixture.requests()).toBe(requests);
  });

  it("does not retry a bad request whose text reads like a timeout", async () => {
    const fixture = await serve(fail(400, { error: { message: "upstream timeout 503 overloaded" } }));
    const { failure } = await run(fixture.origin);
    expect(failure?.detail.class).toBe("bad_request");
    expect(fixture.requests()).toBe(1);
  });

  it("stores no key or response body, whether the key is echoed in the body or a header", async () => {
    const fixture = await serve(
      fail(
        401,
        { error: { message: `Incorrect API key: ${KEY}`, code: KEY }, prompt: "echoed-private-prompt" },
        { "x-request-id": KEY },
      ),
    );
    const { failure, messages, stored } = await run(fixture.origin);
    expect(failure?.detail.class).toBe("auth");
    expect(failure?.detail).not.toHaveProperty("request_id");
    expect(failure?.detail).not.toHaveProperty("code");
    expect(JSON.stringify(failure)).not.toContain(KEY);
    expect(JSON.stringify(failure)).not.toContain("echoed-private-prompt");
    expect(messages).not.toContain(KEY);
    expect(stored).not.toContain(KEY);
  });

  it("classifies a mid-stream reset and retries it when it cost nothing", async () => {
    const fixture = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ index: 0, delta: { role: "assistant", content: "par" }, finish_reason: null }), () => {
        setTimeout(() => response.socket?.destroy(), 20);
      });
    });
    const { failure } = await run(fixture.origin);
    expect(failure?.detail).toMatchObject({ class: "stream_interrupted", retries_used: 3, zero_usage: true });
    expect(failure?.detail.cause_codes?.length).toBeGreaterThan(0);
    expect(fixture.requests()).toBe(4);
  });

  it("classifies a DNS failure", async () => {
    const { failure } = await run("http://no-such-host.invalid");
    expect(failure?.detail).toMatchObject({ class: "dns", retries_used: 0 });
    expect(failure?.detail.status).toBeUndefined();
  });

  it("retries a reset pooled connection on a new one", async () => {
    const served = new Map<Socket, number>();
    const chats: number[] = [];
    const held: ServerResponse[] = [];
    let origin = "";
    const fixture = await serve((request, response, count) => {
      if (request.url === "/hold") return;
      const before = served.get(request.socket) ?? 0;
      served.set(request.socket, before + 1);
      if (count === 0) {
        // Hold both warm-up requests so the pool ends up with two connections.
        held.push(response);
        if (held.length === 2) for (const warm of held) warm.end("ok");
        return;
      }
      chats.push(before);
      if (before === 0) return succeed(request, response, count);
      // Another caller takes the reset connection's place in the pool, so only the other stale one is free.
      request.socket.destroy();
      setTimeout(() => void fetch(`${origin}/hold`).catch(() => undefined), 20);
    });
    origin = fixture.origin;
    await Promise.all([1, 2].map(async () => (await fetch(`${fixture.origin}/warm`)).text()));
    // The pool frees a connection one tick after its response ends.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const { failure } = await run(fixture.origin);

    expect(failure).toBeUndefined();
    // The first request reused a pooled connection and was reset; the retry did not reuse the other one.
    expect(chats).toEqual([1, 0]);
  });

  // Pi's Google adapters refuse an injected fetch, so these requests carry no probe.
  describe.each(["google-generative-ai", "google-vertex"])("over %s", (api) => {
    it("reaches the model", async () => {
      const fixture = await serve((_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const candidate = { content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" };
        response.end(`data: ${JSON.stringify({ candidates: [candidate] })}\n\n`);
      });
      const { failure, messages } = await run(fixture.origin, api);
      expect(failure).toBeUndefined();
      expect(messages).toContain("done");
    });

    it("classifies from the error body and stores no echoed key", async () => {
      const fixture = await serve(
        fail(400, { error: { code: 400, message: `API key not valid: ${KEY}. timeout`, status: "INVALID_ARGUMENT" } }),
      );
      const { failure, messages, stored } = await run(fixture.origin, api);
      expect(failure?.detail).toMatchObject({ class: "bad_request", retries_used: 0 });
      expect(failure?.text).toContain("API key not valid");
      expect(JSON.stringify(failure)).not.toContain(KEY);
      expect(messages).not.toContain(KEY);
      expect(stored).not.toContain(KEY);
    });
  });
});
