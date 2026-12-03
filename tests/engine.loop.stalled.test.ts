import { describe, expect, it, vi } from "vitest";
import { EngineError } from "../src/engine/errors.js";
import { loadEnginePipeline, runScenario, scriptedExecutor } from "./helpers/engineHarness.js";

vi.mock("../src/engine/decide.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/engine/decide.js")>()),
  decide: () => [],
}));

describe("runEngine: stall guard", () => {
  it("throws ENGINE_STALLED instead of waiting forever when decide returns nothing and nothing is running", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const executor = scriptedExecutor();
    const error = await runScenario({ pipeline, executor }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe("ENGINE_STALLED");
    expect(executor.calls).toEqual([]);
  });
});
