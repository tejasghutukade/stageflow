import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StageLogLine } from "../src/agent/activity.js";
import { createLogger } from "../src/logging/logger.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { startStageHeartbeat } from "../src/runtime/stageHeartbeat.js";
import type { StageLogEvent } from "../src/runstore/port.js";

const RUN = "run-1";

function fixture() {
  const events: StageLogEvent[] = [];
  const state = { runStatus: "running", attempt: 1, startedAt: new Date().toISOString() };
  const push = (event: StageLogLine) => events.push({ ...event, at: new Date().toISOString() });
  const lines: string[] = [];
  const logger = createLogger({ level: "info", format: "json", write: (line) => lines.push(line) });
  const stop = startStageHeartbeat({
    intervalMs: 60_000,
    logger,
    activeRuns: () => [RUN],
    store: {
      readRunOwnerAllOwners: async () => LOCAL_OWNER,
      readRun: async () => ({ status: state.runStatus, stages: [{ stage_id: "build" }, { stage_id: "later" }] }) as never,
      getLatestStageExecution: async (_owner, _runId, stageId) =>
        stageId === "build" ? ({ attempt: state.attempt, started_at: state.startedAt }) as never : null,
      listStageEvents: async () => [...events],
    },
  });
  const beats = () => lines.map((line) => JSON.parse(line)).filter((record) => record.event === "stage.heartbeat");
  return { push, state, stop, beats, lines };
}

describe("stage heartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("logs one line per interval during one long tool call, with no output or arguments", async () => {
    const { push, stop, beats, lines } = fixture();
    push({ event: "started" });
    push({ event: "tool_start", toolName: "read", toolCallId: "a" });
    push({ event: "tool_end", toolName: "read", toolCallId: "a", isError: false, resultPreview: "OUTPUT-MARKER" });
    push({ event: "tool_start", toolName: "bash", toolCallId: "b", argsPreview: "ARGS-MARKER" });

    await vi.advanceTimersByTimeAsync(12 * 60_000 + 100);

    expect(beats()).toHaveLength(12);
    expect(beats().at(-1)).toMatchObject({
      run_id: RUN,
      stage_id: "build",
      attempt: 1,
      elapsed_seconds: 720,
      last_activity: "tool_start",
      last_activity_at: "2026-01-01T00:00:00.000Z",
      tool: "bash",
    });
    expect(lines.join("\n")).not.toMatch(/MARKER/);
    stop();
  });

  it("names no tool once the call has ended", async () => {
    const { push, stop, beats } = fixture();
    push({ event: "started" });
    push({ event: "tool_start", toolName: "bash", toolCallId: "b" });
    push({ event: "tool_end", toolName: "bash", toolCallId: "b", isError: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(beats()[0]).toMatchObject({ last_activity: "tool_end" });
    expect(beats()[0]).not.toHaveProperty("tool");
    stop();
  });

  it.each([
    ["succeeded", { event: "succeeded" }],
    ["failed, abandoned or timed out", { event: "failed", reason: "abandoned" }],
    ["waits for the operator", { event: "waiting_for_input" }],
    ["is interrupted", { event: "interrupted", reason: "stop" }],
  ])("logs nothing after the stage %s", async (_name, end) => {
    const { push, stop, beats } = fixture();
    push({ event: "started" });
    await vi.advanceTimersByTimeAsync(60_000);
    push(end as StageLogLine);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(beats()).toHaveLength(1);
    stop();
  });

  it("logs nothing for a cancelled run, and nothing after it is stopped", async () => {
    const { push, state, stop, beats } = fixture();
    push({ event: "started" });
    state.runStatus = "cancelled";
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(beats()).toHaveLength(0);
    state.runStatus = "running";
    stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(beats()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
