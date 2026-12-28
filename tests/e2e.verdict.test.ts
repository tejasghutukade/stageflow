import { describe, expect, it } from "vitest";
import { classifyReason, ModelMiss, ProviderError, runAttempts, type Rung } from "../e2e/lib/verdict.js";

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
