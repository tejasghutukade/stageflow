import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

async function load() {
  return import("../src/runtime/stageConcurrency.js");
}

describe("readStageExecutionMode", () => {
  it("defaults to inprocess", async () => {
    const { readStageExecutionMode } = await load();
    expect(readStageExecutionMode({})).toBe("inprocess");
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "inprocess" })).toBe("inprocess");
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "bogus" })).toBe("inprocess");
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "Process" })).toBe("inprocess");
  });

  it("logs once per unknown STAGEFLOW_STAGE_EXECUTION value", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { readStageExecutionMode } = await load();
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "proc" })).toBe("inprocess");
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "proc" })).toBe("inprocess");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toBe(
      "[stageflow] Unknown STAGEFLOW_STAGE_EXECUTION=proc; using inprocess.",
    );
  });

  it("keeps process as an opt-in and logs the deprecation once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { readStageExecutionMode, PROCESS_MODE_DEPRECATION } = await load();
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "process" })).toBe("process");
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "process" })).toBe("process");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain(PROCESS_MODE_DEPRECATION);
  });

  it("an explicit override wins and logs nothing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { readStageExecutionMode } = await load();
    expect(readStageExecutionMode({ STAGEFLOW_STAGE_EXECUTION: "process" }, "inprocess")).toBe("inprocess");
    expect(readStageExecutionMode({}, "process")).toBe("process");
    expect(log).not.toHaveBeenCalled();
  });
});
