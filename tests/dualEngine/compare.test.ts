import { describe, expect, it } from "vitest";
import { compareRuns, type NormalisedRun } from "../../src/engine/shadow/compare.js";

const env = (summary: string) => ({ status: "success" as const, summary, artifacts: [], payload: { v: 1 } });

function run(overrides: Partial<NormalisedRun> = {}): NormalisedRun {
  return {
    status: "succeeded",
    stages: {
      a: { final: "succeeded", attempts: 1, envelope: env("a") },
      b: { final: "succeeded", attempts: 1, envelope: env("b") },
      c: { final: "succeeded", attempts: 1, envelope: env("c") },
    },
    happensBefore: [["a", "b"], ["a", "c"]],
    gates: {},
    ...overrides,
  };
}

describe("compareRuns", () => {
  it("agrees on identical runs", () => {
    expect(compareRuns(run(), run())).toEqual([]);
  });

  it("diverges on final status", () => {
    expect(compareRuns(run(), run({ status: "failed" })).map((d) => d.field)).toEqual(["status"]);
  });

  it("diverges on a stage's attempt count", () => {
    const other = run();
    other.stages.b = { final: "succeeded", attempts: 2, envelope: env("b") };
    expect(compareRuns(run(), other).map((d) => d.field)).toEqual(["stages.b.attempts"]);
  });

  it("diverges on a missing happens-before pair", () => {
    expect(compareRuns(run(), run({ happensBefore: [["a", "b"]] })).map((d) => d.field)).toEqual(["happensBefore"]);
  });

  it("agrees when parallel stages finish in a different order", () => {
    expect(compareRuns(run(), run({ happensBefore: [["a", "c"], ["a", "b"]] }))).toEqual([]);
  });

  it("ignores envelope fields other than the payload, and diverges on a payload", () => {
    const other = run();
    other.stages.a = { final: "succeeded", attempts: 1, envelope: { ...env("different summary") } };
    expect(compareRuns(run(), other)).toEqual([]);
    other.stages.a = { final: "succeeded", attempts: 1, envelope: { ...env("a"), payload: { v: 2 } } };
    expect(compareRuns(run(), other).map((d) => d.field)).toEqual(["stages.a.envelope"]);
  });

  it("diverges on a session mode and on the number of replays", () => {
    const modes = run({ sessionModes: { a: ["none", "feedback_resume"] } });
    expect(compareRuns(modes, run({ sessionModes: { a: ["none", "new_session"] } })).map((d) => d.field)).toEqual([
      "sessionModes",
    ]);
    expect(compareRuns(modes, modes)).toEqual([]);
    expect(compareRuns(run({ replays: { a: 1 } }), run({ replays: { a: 2 } })).map((d) => d.field)).toEqual(["replays"]);
    expect(compareRuns(run({ status: "waiting" }), run({ status: "failed" })).map((d) => d.field)).toEqual(["status"]);
  });
});
