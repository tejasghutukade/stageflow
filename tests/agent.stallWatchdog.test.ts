import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStallWatchdog,
  resolveAgentStallTimeoutMs,
  resolveStageStallTimeoutMs,
  stallTimeoutMsFromSeconds,
} from "../src/agent/stallWatchdog.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createStallWatchdog", () => {
  it("fires after silence and resets on touch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onStall = vi.fn();
    const watchdog = createStallWatchdog({ ms: 1000, onStall });

    await vi.advanceTimersByTimeAsync(900);
    expect(onStall).not.toHaveBeenCalled();
    watchdog.touch();
    await vi.advanceTimersByTimeAsync(900);
    expect(onStall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(watchdog.stalled).toBe(true);
    watchdog.dispose();
  });

  it("pauses while held and resumes after the last nested release", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onStall = vi.fn();
    const watchdog = createStallWatchdog({ ms: 1000, onStall });
    const releaseOuter = watchdog.hold();
    const releaseInner = watchdog.hold();

    await vi.advanceTimersByTimeAsync(5000);
    expect(onStall).not.toHaveBeenCalled();
    releaseInner();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onStall).not.toHaveBeenCalled();
    releaseOuter();
    await vi.advanceTimersByTimeAsync(999);
    expect(onStall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onStall).toHaveBeenCalledTimes(1);
    watchdog.dispose();
  });

  it("does not arm when ms is 0", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onStall = vi.fn();
    const watchdog = createStallWatchdog({ ms: 0, onStall });
    watchdog.touch();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onStall).not.toHaveBeenCalled();
    expect(watchdog.stalled).toBe(false);
    watchdog.dispose();
  });

  it("dispose clears the timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onStall = vi.fn();
    const watchdog = createStallWatchdog({ ms: 1000, onStall });
    watchdog.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onStall).not.toHaveBeenCalled();
    expect(watchdog.stalled).toBe(false);
  });
});

describe("stall timeout parsing", () => {
  it("defaults to 180 seconds, keeps agent empty-as-zero parsing, and keeps the knobs independent", () => {
    expect(stallTimeoutMsFromSeconds(undefined)).toBe(180_000);
    expect(stallTimeoutMsFromSeconds("")).toBe(0);
    expect(stallTimeoutMsFromSeconds("0")).toBe(0);
    expect(resolveAgentStallTimeoutMs({ STAGEFLOW_AGENT_STALL_SECONDS: "30" })).toBe(30_000);
    expect(resolveAgentStallTimeoutMs({ STAGEFLOW_AGENT_STALL_SECONDS: "" })).toBe(0);
    expect(resolveStageStallTimeoutMs({})).toBe(180_000);
    expect(resolveStageStallTimeoutMs({ STAGEFLOW_STAGE_STALL_SECONDS: "45" })).toBe(45_000);
    expect(resolveStageStallTimeoutMs({ STAGEFLOW_STAGE_STALL_SECONDS: "0" })).toBe(0);
    expect(() => resolveStageStallTimeoutMs({ STAGEFLOW_STAGE_STALL_SECONDS: "" })).toThrow(/STAGEFLOW_STAGE_STALL_SECONDS/);
    expect(() => resolveStageStallTimeoutMs({ STAGEFLOW_STAGE_STALL_SECONDS: "nope" })).toThrow(/STAGEFLOW_STAGE_STALL_SECONDS/);
    expect(() => resolveStageStallTimeoutMs({ STAGEFLOW_STAGE_STALL_SECONDS: "-5" })).toThrow(/STAGEFLOW_STAGE_STALL_SECONDS/);
    expect(
      resolveStageStallTimeoutMs({
        STAGEFLOW_AGENT_STALL_SECONDS: "0",
        STAGEFLOW_STAGE_STALL_SECONDS: "180",
      }),
    ).toBe(180_000);
  });
});
