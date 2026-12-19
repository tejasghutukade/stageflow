import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StageActivityEvent } from "../src/agent/activity.js";
import {
  createStageSessionManager,
  HOST_RESTART_TOOL_RESULT,
  PiAgentAdapter,
  StageSessionReconstructError,
} from "../src/agent/piAdapter.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { buildStageRoots, type StageRoots } from "../src/runtime/stageRoots.js";
import { ASK_OPERATOR_TOOL_NAME, EMIT_STAGE_ENVELOPE_TOOL_NAME } from "../src/tools/stageToolNames.js";

const PROVIDER = "faux-restart-retry";
const MODEL = "stage-model";
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function roots(): Promise<StageRoots> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-pi-restart-retry-"));
  tempDirs.push(dir);
  return buildStageRoots(dir, "hello");
}

type Seen = { roles: string[]; userTexts: string[]; toolResults: Array<{ text: string; isError: unknown }> };

/** A scripted model that records the conversation of every call it gets. */
function fakeModel(responses: FauxResponseStep[]) {
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
  const seen: Seen[] = [];
  faux.setResponses(
    responses.map((step) => (context, options, state, model) => {
      const messages = context.messages as Array<{ role: string; content: unknown }>;
      seen.push({
        roles: messages.map((message) => message.role),
        userTexts: messages.filter((message) => message.role === "user").map((message) => textOf(message.content)),
        toolResults: messages
          .filter((message) => message.role === "toolResult")
          .map((message) => ({ text: textOf(message.content), isError: (message as { isError?: unknown }).isError })),
      });
      return typeof step === "function" ? step(context, options, state, model) : step;
    }),
  );
  const modelAccess: ModelAccess = {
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
  return { faux, seen, modelAccess };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
}

const emit = () =>
  fauxAssistantMessage(
    fauxToolCall(EMIT_STAGE_ENVELOPE_TOOL_NAME, { status: "success", summary: "done", artifacts: [], payload: {} }),
  );

function open(stageRoots: StageRoots, modelAccess: ModelAccess, activity: StageActivityEvent[] = []) {
  return new PiAgentAdapter(modelAccess).openStage({
    owner: LOCAL_OWNER,
    roots: stageRoots,
    stage: { id: "hello", system_prompt: "Say hello.", model: `${PROVIDER}/${MODEL}` },
    task: { id: "t1", goal: "Say hello" },
    priorEnvelope: null,
    onActivity: (event) => activity.push(event),
  });
}

function retried(activity: StageActivityEvent[]) {
  return activity.filter((event) => event.event === "turn_retried_after_restart");
}

describe("Pi adapter: an attempt reopened after the Host stopped mid model turn", () => {
  it("retries the turn from the last complete message instead of failing", async () => {
    const stageRoots = await roots();
    const prior = await createStageSessionManager(stageRoots, "hello");
    prior.appendMessage({ role: "user", content: "Begin this stage.", timestamp: Date.now() });

    const model = fakeModel([emit()]);
    const activity: StageActivityEvent[] = [];
    const handle = open(stageRoots, model.modelAccess, activity);
    const done = await handle.next();
    await handle.close();

    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
    expect(model.seen).toHaveLength(1);
    expect(model.seen[0]?.userTexts).toEqual(["Begin this stage."]);
    expect(retried(activity)).toEqual([{ event: "turn_retried_after_restart", from: "last_message" }]);
  });

  it("retries from before an aborted reply the stop left at the end of the session", async () => {
    const stageRoots = await roots();
    const prior = await createStageSessionManager(stageRoots, "hello");
    prior.appendMessage({ role: "user", content: "Begin this stage.", timestamp: Date.now() });
    prior.appendMessage(fauxAssistantMessage("Half an ans", { stopReason: "aborted" }));

    const model = fakeModel([emit()]);
    const activity: StageActivityEvent[] = [];
    const handle = open(stageRoots, model.modelAccess, activity);
    const done = await handle.next();
    await handle.close();

    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
    expect(model.seen).toHaveLength(1);
    // Without the trim the turn would end on the aborted reply and the stage would fail with no envelope.
    expect(model.seen[0]?.userTexts).toEqual(["Begin this stage."]);
    expect(retried(activity)).toEqual([{ event: "turn_retried_after_restart", from: "last_message" }]);
  });

  it("starts the attempt again when the session holds no messages", async () => {
    const stageRoots = await roots();
    await createStageSessionManager(stageRoots, "hello");

    const model = fakeModel([emit()]);
    const activity: StageActivityEvent[] = [];
    const handle = open(stageRoots, model.modelAccess, activity);
    const done = await handle.next();
    await handle.close();

    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
    expect(model.seen).toHaveLength(1);
    expect(model.seen[0]?.userTexts).toHaveLength(1);
    expect(model.seen[0]?.userTexts[0]).toContain("Begin this stage");
    expect(retried(activity)).toEqual([{ event: "turn_retried_after_restart", from: "start" }]);
  });

  it("still resumes an open tool call with the operator's answer", async () => {
    const stageRoots = await roots();
    const prior = await createStageSessionManager(stageRoots, "hello");
    prior.appendMessage({ role: "user", content: "Begin this stage.", timestamp: Date.now() });
    prior.appendMessage(
      fauxAssistantMessage(
        fauxToolCall(ASK_OPERATOR_TOOL_NAME, { kind: "free_text", id: "prompt-1", message: "Which module?" }, { id: "call-1" }),
        { stopReason: "toolUse" },
      ),
    );

    const model = fakeModel([emit()]);
    const activity: StageActivityEvent[] = [];
    const handle = open(stageRoots, model.modelAccess, activity);
    handle.deliverAnswer({ promptId: "prompt-1", kind: "free_text", text: "payments" });
    const done = await handle.next();
    await handle.close();

    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
    expect(model.seen[0]?.roles.slice(0, 3)).toEqual(["user", "assistant", "toolResult"]);
    expect(retried(activity)).toEqual([]);
  });

  it("closes a tool call the stop left open and goes on with the turn", async () => {
    const stageRoots = await roots();
    const prior = await createStageSessionManager(stageRoots, "hello");
    prior.appendMessage({ role: "user", content: "Begin this stage.", timestamp: Date.now() });
    prior.appendMessage(
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 600" }, { id: "call-bash" }), { stopReason: "toolUse" }),
    );

    const model = fakeModel([emit()]);
    const activity: StageActivityEvent[] = [];
    const handle = open(stageRoots, model.modelAccess, activity);
    const done = await handle.next();
    await handle.close();

    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
    expect(model.seen).toHaveLength(1);
    expect(model.seen[0]?.toolResults).toEqual([{ text: HOST_RESTART_TOOL_RESULT, isError: true }]);
    expect(retried(activity)).toEqual([{ event: "turn_retried_after_restart", from: "tool_call" }]);
  });

  it("closes other open calls but keeps an open ask_operator for its answer", async () => {
    const stageRoots = await roots();
    const prior = await createStageSessionManager(stageRoots, "hello");
    prior.appendMessage({ role: "user", content: "Begin this stage.", timestamp: Date.now() });
    prior.appendMessage(
      fauxAssistantMessage(
        [
          fauxToolCall("bash", { command: "sleep 600" }, { id: "call-bash" }),
          fauxToolCall(ASK_OPERATOR_TOOL_NAME, { kind: "free_text", id: "prompt-1", message: "Which module?" }, { id: "call-ask" }),
        ],
        { stopReason: "toolUse" },
      ),
    );

    const model = fakeModel([emit()]);
    const activity: StageActivityEvent[] = [];
    const handle = open(stageRoots, model.modelAccess, activity);
    handle.deliverAnswer({ promptId: "prompt-1", kind: "free_text", text: "payments" });
    const done = await handle.next();
    await handle.close();

    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
    expect(model.seen[0]?.toolResults.map((result) => result.text)).toEqual([
      HOST_RESTART_TOOL_RESULT,
      JSON.stringify({ promptId: "prompt-1", kind: "free_text", text: "payments" }),
    ]);
    expect(retried(activity)).toEqual([]);
  });

  it("still fails closed on a corrupt session file", async () => {
    const stageRoots = await roots();
    const sessionFile = path.join(stageRoots.runWorkspaceDir, "stages", "hello", "attempts", "1", "pi-session.jsonl");
    await mkdir(path.dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, "{not-valid-json\n");
    expect(() => open(stageRoots, fakeModel([]).modelAccess)).toThrow(StageSessionReconstructError);
  });
});
