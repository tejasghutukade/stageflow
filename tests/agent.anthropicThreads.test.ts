import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSessionStep, type SessionStep } from "../src/agent/sessionStep.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRefusingToolExecutor } from "../src/toolExecutor/refusing.js";

/**
 * Since 1.5.1 Pi sends only the new messages of an Anthropic session and names the previous reply. Stageflow rewrites
 * context (compaction) and payloads (its extensions), so these tests pin that the server never continues from history
 * the session no longer has. The server here is a stand-in for api.anthropic.com.
 */
type Body = {
  thread?: { type: "create" | "continue"; previous_message_id?: string };
  messages: Array<{ role: string; content: unknown }>;
  system?: unknown;
};
type Reply = { text: string } | { status: number; error: Record<string, unknown> };

const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function fakeAnthropic(reply: (body: Body, index: number) => Reply): Promise<{ url: string; bodies: Body[] }> {
  const bodies: Body[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
      const index = bodies.push(body) - 1;
      const answer = reply(body, index);
      if ("status" in answer) {
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: answer.error }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: { type: string } & Record<string, unknown>) =>
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      send({
        type: "message_start",
        message: {
          id: `msg_${index}`,
          type: "message",
          role: "assistant",
          model: "claude-test",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer.text } });
      send({ type: "content_block_stop", index: 0 });
      send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
      send({ type: "message_stop" });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

async function openStep(url: string): Promise<SessionStep> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-threads-"));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const opened = await openSessionStep({
    owner: LOCAL_OWNER,
    purpose: "stage",
    modelAccess: {
      async openModelRuntime() {
        const runtime = await ModelRuntime.create({
          authPath: path.join(root, "auth.json"),
          modelsPath: path.join(root, "models.json"),
          refreshOnCreate: false,
        });
        runtime.registerProvider("fake-anthropic", {
          api: "anthropic-messages",
          baseUrl: url,
          apiKey: "test",
          models: [{
            id: "claude-test",
            name: "claude-test",
            contextWindow: 100_000,
            maxTokens: 1000,
            input: ["text"],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: { supportsMessageThreads: true },
          }],
        });
        return runtime;
      },
    },
    modelRef: "fake-anthropic/claude-test",
    cwd: root,
    agentDir: path.join(root, "agent"),
    sessionManager: SessionManager.inMemory(root),
    systemPrompt: "Stage assignment.",
    context: { workingState: true },
    tools: () => ({
      names: [],
      custom: [],
      builtins: { executor: createRefusingToolExecutor({ owner: LOCAL_OWNER, id: "none", root, reason: "none" }) },
    }),
  });
  if (!opened.ok) throw new Error(opened.failure.message);
  cleanup.push(() => opened.step.shutdown());
  return opened.step;
}

const sent = (body: Body | undefined) => JSON.stringify(body?.messages);

describe("Anthropic message threads in a Stageflow session", () => {
  it("continues a thread while the history is unchanged", async () => {
    const api = await fakeAnthropic((_body, index) => ({ text: `answer ${index}` }));
    const step = await openStep(api.url);
    await step.run({ prompt: "first" });
    await step.run({ prompt: "second" });
    expect(api.bodies.map((body) => body.thread?.type)).toEqual(["create", "continue"]);
    expect(api.bodies[1]?.thread?.previous_message_id).toBe("msg_0");
    expect(sent(api.bodies[1])).not.toContain("first");
  }, 30_000);

  it("sends the full history again when the server no longer has the thread", async () => {
    const api = await fakeAnthropic((body, index) =>
      body.thread?.type === "continue"
        ? {
            status: 404,
            error: { type: "not_found_error", message: "gone", details: { error_code: "thread_not_found" } },
          }
        : { text: `answer ${index}` },
    );
    const step = await openStep(api.url);
    await step.run({ prompt: "first" });
    await step.run({ prompt: "second" });
    expect(api.bodies.map((body) => body.thread?.type)).toEqual(["create", "continue", "create"]);
    expect(sent(api.bodies[2])).toContain("first");
    expect(sent(api.bodies[2])).toContain("second");
    expect(step.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  }, 30_000);

  it("stops using threads when the endpoint rejects the field", async () => {
    const api = await fakeAnthropic((body, index) =>
      body.thread !== undefined
        ? {
            status: 400,
            error: { type: "invalid_request_error", message: "thread: Extra inputs are not permitted" },
          }
        : { text: `answer ${index}` },
    );
    const step = await openStep(api.url);
    await step.run({ prompt: "first" });
    await step.run({ prompt: "second" });
    expect(api.bodies.map((body) => body.thread?.type)).toEqual(["create", undefined, undefined]);
    expect(sent(api.bodies[2])).toContain("first");
    expect(step.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  }, 30_000);

  it("starts a new thread from the summary after a compaction, with the stage prompt intact", async () => {
    let overflowed = false;
    const bulk = "lorem ipsum dolor sit amet ".repeat(5000);
    const api = await fakeAnthropic((body, index) => {
      if (index === 0) return { text: bulk };
      if (sent(body)?.includes("# Instructions")) return { text: "## Goal\nsummary-of-the-start" };
      if (!overflowed && sent(body)?.includes("second")) {
        overflowed = true;
        return {
          status: 400,
          error: { type: "invalid_request_error", message: "prompt is too long: 500000 tokens > 100000 maximum" },
        };
      }
      return { text: "answer" };
    });
    const step = await openStep(api.url);
    await step.run({ prompt: `first ${bulk}` });
    await step.run({ prompt: "second" });
    const last = api.bodies.at(-1);
    expect(last?.thread).toEqual({ type: "create" });
    expect(sent(last)).toContain("summary-of-the-start");
    expect(JSON.stringify(last?.system)).toContain("Stage assignment.");
    expect(step.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  }, 30_000);
});
