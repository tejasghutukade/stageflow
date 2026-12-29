export type Rung = { model: string; free: boolean };

export type AttemptOutcome = "pass" | "provider_error" | "platform_failure" | "model_miss";

export type Attempt = { model: string; free: boolean; outcome: AttemptOutcome; detail?: string };

export type Verdict = "pass" | "fail" | "inconclusive";

export type AttemptResult = { verdict: Verdict; flaky: boolean; reason?: string; attempts: Attempt[] };

export class ProviderError extends Error {}

export class ModelMiss extends Error {}

const PROVIDER =
  /provider error|\b(402|429|502|503|504|529)\b|rate.?limit|insufficient credits|no endpoints|no allowed providers|overloaded|data policy|temporarily unavailable/i;

const MODEL =
  /missing emit_stage_envelope|stage timed out|payload|schema|verification|verify|checklist|attestation|envelope|max.?turns|feedback_loop/i;

export function classifyReason(reason: string): "provider" | "model" | "platform" {
  if (PROVIDER.test(reason)) return "provider";
  if (MODEL.test(reason)) return "model";
  return "platform";
}

export function errorForReason(reason: string, context: string): Error {
  const message = `${context}: ${reason}`;
  const kind = classifyReason(reason);
  if (kind === "provider") return new ProviderError(message);
  if (kind === "model") return new ModelMiss(message);
  return new Error(message);
}

export function outcomeOf(error: unknown): AttemptOutcome {
  if (error instanceof ProviderError) return "provider_error";
  return error instanceof ModelMiss ? "model_miss" : "platform_failure";
}

/** One try with no escalation, for zero-model checks and the canary. */
export async function tryOnce(rung: Rung, attempt: () => Promise<void>): Promise<Attempt> {
  const base = { model: rung.model, free: rung.free };
  try {
    await attempt();
    return { ...base, outcome: "pass" };
  } catch (error) {
    return { ...base, outcome: outcomeOf(error), detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Models the canary tries: every free one, and the reference when paid use is allowed. */
export function canaryCandidates(rungs: Rung[], paidAllowed: boolean): Rung[] {
  const reference = rungs.find((r) => !r.free);
  return rungs.filter((r) => r.free || (r === reference && paidAllowed));
}

export function judgeCanary(rungs: Rung[], attempts: Attempt[]): { rungs: Rung[]; verdict: Verdict; reason?: string } {
  const passed = new Set(attempts.filter((a) => a.outcome === "pass").map((a) => a.model));
  const platform = attempts.find((a) => a.outcome === "platform_failure");
  const reason = (platform ?? attempts.find((a) => a.outcome !== "pass"))?.detail;
  return {
    // A free model that fails the canary is dropped; paid ones stay as the fallback.
    rungs: rungs.filter((r) => !r.free || passed.has(r.model)),
    verdict: platform ? "fail" : passed.size > 0 ? "pass" : "inconclusive",
    ...(reason ? { reason } : {}),
  };
}

/** Why the scenarios after this one must not run. The first reason wins. */
export function gateAfter(
  scenario: { id: string; tier: number },
  verdict: Verdict | "skipped",
  gate: string | undefined,
): string | undefined {
  if (gate !== undefined) return gate;
  if (scenario.tier === 0 && verdict === "fail") return "a zero-model check failed";
  return scenario.id === "canary" && verdict !== "pass" ? "no model passed the canary" : undefined;
}

export async function runAttempts(input: {
  rungs: Rung[];
  attempt: (rung: Rung) => Promise<void>;
  /** Why no further paid attempt may start (budget, disabled), or undefined. */
  paidBlocked: () => Promise<string | undefined>;
  requiresPaid?: boolean;
}): Promise<AttemptResult> {
  const rungs = input.requiresPaid ? input.rungs.filter((r) => !r.free) : input.rungs;
  const reference = input.rungs.find((r) => !r.free)?.model;
  const attempts: Attempt[] = [];
  let missedOnReference = 0;
  let blocked: string | undefined;
  let index = 0;
  const flaky = () => attempts.some((a) => a.outcome === "model_miss");

  while (index < rungs.length) {
    const rung = rungs[index]!;
    if (!rung.free) {
      blocked = await input.paidBlocked();
      if (blocked !== undefined) break;
    }
    const record = (outcome: AttemptOutcome, detail?: string) =>
      attempts.push({ model: rung.model, free: rung.free, outcome, ...(detail ? { detail } : {}) });
    try {
      await input.attempt(rung);
      const wasFlaky = flaky();
      record("pass");
      return { verdict: "pass", flaky: wasFlaky, attempts };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (error instanceof ProviderError) {
        record("provider_error", detail);
        index += 1;
      } else if (error instanceof ModelMiss) {
        record("model_miss", detail);
        if (rung.model !== reference) index += 1;
        else if (++missedOnReference >= 2) return { verdict: "fail", flaky: false, reason: detail, attempts };
      } else {
        record("platform_failure", detail);
        return { verdict: "fail", flaky: false, reason: detail, attempts };
      }
    }
  }
  const last = attempts.at(-1)?.detail;
  const reason = blocked !== undefined ? `no paid attempt allowed (${blocked})` : "no model rung left to try";
  return { verdict: "inconclusive", flaky: false, reason: last ? `${reason}; last: ${last}` : reason, attempts };
}
