import { describe, expect, it } from "vitest";
import { expectSucceeded, type Run } from "../e2e/lib/scenario.js";
import {
  canaryCandidates,
  classifyReason,
  gateAfter,
  judgeCanary,
  ModelMiss,
  ProviderError,
  runAttempts,
  type Attempt,
  type Rung,
} from "../e2e/lib/verdict.js";

const free1: Rung = { model: "openrouter/a:free", free: true };
const free2: Rung = { model: "openrouter/b:free", free: true };
const ref: Rung = { model: "openrouter/ref", free: false };
const paid2: Rung = { model: "openrouter/other", free: false };
const rungs = [free1, free2, ref, paid2];

function script(...steps: Array<Error | undefined>) {
  const seen: string[] = [];
  return {
    seen,
    attempt: async (rung: Rung) => {
      seen.push(rung.model);
      const step = steps[seen.length - 1];
      if (step) throw step;
    },
  };
}

const run = (steps: ReturnType<typeof script>, extra: Partial<Parameters<typeof runAttempts>[0]> = {}) =>
  runAttempts({ rungs, attempt: steps.attempt, paidBlocked: async () => undefined, ...extra });

describe("classifyReason", () => {
  it("separates provider errors, model misses and platform failures", () => {
    expect(classifyReason("provider error: 429 Rate limit exceeded")).toBe("provider");
    expect(classifyReason("402 Insufficient credits")).toBe("provider");
    expect(classifyReason("No endpoints found that support tool use")).toBe("provider");
    expect(classifyReason("missing emit_stage_envelope")).toBe("model");
    expect(classifyReason("stage timed out after 600000ms")).toBe("model");
    expect(classifyReason("ENOENT: no such file, open '/data/x'")).toBe("platform");
  });
});

describe("runAttempts", () => {
  it("moves to the next rung on a provider error and records both attempts", async () => {
    const s = script(new ProviderError("429"), undefined);
    const result = await run(s);
    expect(result.verdict).toBe("pass");
    expect(result.flaky).toBe(false);
    expect(result.attempts.map((a) => a.outcome)).toEqual(["provider_error", "pass"]);
    expect(s.seen).toEqual([free1.model, free2.model]);
  });

  it("fails at once on a platform failure", async () => {
    const s = script(new Error("expected status 401, got 200"));
    const result = await run(s);
    expect(result.verdict).toBe("fail");
    expect(s.seen).toHaveLength(1);
  });

  it("fails only after two misses on the reference model", async () => {
    const s = script(new ModelMiss("m"), new ModelMiss("m"), new ModelMiss("m"), new ModelMiss("m"));
    const result = await run(s);
    expect(result.verdict).toBe("fail");
    expect(s.seen).toEqual([free1.model, free2.model, ref.model, ref.model]);
  });

  it("flags a pass after a miss as flaky", async () => {
    const result = await run(script(new ModelMiss("m"), undefined));
    expect(result.verdict).toBe("pass");
    expect(result.flaky).toBe(true);
  });

  it("is inconclusive when paid attempts are blocked", async () => {
    const s = script(new ModelMiss("m"), new ModelMiss("m"));
    const result = await run(s, { paidBlocked: async () => "budget" });
    expect(result.verdict).toBe("inconclusive");
    expect(result.reason).toContain("budget");
    expect(s.seen).toEqual([free1.model, free2.model]);
  });

  it("is inconclusive when every rung hits a provider error", async () => {
    const e = new ProviderError("502");
    const result = await run(script(e, e, e, e));
    expect(result.verdict).toBe("inconclusive");
  });

  it("starts on paid rungs when a scenario requires it", async () => {
    const s = script(undefined);
    await run(s, { requiresPaid: true });
    expect(s.seen).toEqual([ref.model]);
  });
});

describe("expectSucceeded", () => {
  const failed = (stage: object, extra: object = {}): Run => ({
    run_id: "r",
    status: "failed",
    stages: [{ stage_id: "s", status: "failed", ...stage }],
    ...extra,
  });

  it("classifies a failed run by who caused it", () => {
    const ok: Run = { run_id: "r", status: "succeeded", stages: [] };
    expect(expectSucceeded(ok)).toBe(ok);
    expect(() => expectSucceeded(failed({ envelope: { status: "failure", summary: "boom" } }))).toThrow(ModelMiss);
    expect(() => expectSucceeded(failed({}, { failed_reason: "provider error: Connection error." }))).toThrow(ProviderError);
    expect(() =>
      expectSucceeded(failed({ events: [{ event: "failed", reason: "missing emit_stage_envelope" }] })),
    ).toThrow(ModelMiss);
    let other: unknown;
    try {
      expectSucceeded(failed({}, { failed_reason: "database is locked" }));
    } catch (error) {
      other = error;
    }
    expect(other).toBeInstanceOf(Error);
    expect(other).not.toBeInstanceOf(ModelMiss);
    expect(other).not.toBeInstanceOf(ProviderError);
  });
});

describe("canary policy", () => {
  const attempt = (rung: Rung, outcome: Attempt["outcome"]): Attempt => ({ ...rung, outcome });

  it("tries the free models and only the reference among the paid ones", () => {
    expect(canaryCandidates(rungs, true)).toEqual([free1, free2, ref]);
    expect(canaryCandidates(rungs, false)).toEqual([free1, free2]);
  });

  it("drops failing free models, keeps paid ones and lets a platform failure win", () => {
    const judged = judgeCanary(rungs, [attempt(free1, "model_miss"), attempt(free2, "pass"), attempt(ref, "provider_error")]);
    expect(judged.rungs).toEqual([free2, ref, paid2]);
    expect(judged.verdict).toBe("pass");
    expect(judgeCanary(rungs, [attempt(free1, "pass"), attempt(ref, "platform_failure")]).verdict).toBe("fail");
    expect(judgeCanary(rungs, [attempt(free1, "provider_error")]).verdict).toBe("inconclusive");
  });

  it("stops later scenarios after a failed zero-model check or canary", () => {
    expect(gateAfter({ id: "boot", tier: 0 }, "fail", undefined)).toMatch(/zero-model/);
    expect(gateAfter({ id: "canary", tier: 1 }, "inconclusive", undefined)).toMatch(/canary/);
    expect(gateAfter({ id: "canary", tier: 1 }, "skipped", "earlier")).toBe("earlier");
    expect(gateAfter({ id: "artifacts", tier: 2 }, "fail", undefined)).toBeUndefined();
  });
});
