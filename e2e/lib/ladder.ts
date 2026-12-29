import type { ListedModel } from "./openrouter.js";
import type { Rung } from "./verdict.js";

export type ModelsConfig = { free: string[]; paid: string[] };

const MAX_FREE_RUNGS = 2;
/** Below this many free requests a scenario would likely die half way. */
export const MIN_FREE_REQUESTS = 10;

export function buildRungs(input: {
  config: ModelsConfig;
  models: ListedModel[];
  freeRemaining: number | undefined;
  now?: Date;
}): { rungs: Rung[]; skipped: Array<{ model: string; reason: string }> } {
  const now = input.now ?? new Date();
  const byId = new Map(input.models.map((m) => [m.id, m]));
  const skipped: Array<{ model: string; reason: string }> = [];
  const usable = (id: string) => {
    const model = byId.get(id);
    const reason = !model
      ? "not listed by OpenRouter"
      : !model.supported_parameters?.includes("tools")
        ? "no tool support"
        : model.expiration_date && new Date(model.expiration_date) <= now
          ? "expired"
          : undefined;
    if (reason) skipped.push({ model: id, reason });
    return !reason;
  };
  const freeExhausted = input.freeRemaining !== undefined && input.freeRemaining < MIN_FREE_REQUESTS;
  const free = freeExhausted ? [] : input.config.free.filter(usable).slice(0, MAX_FREE_RUNGS);
  const paid = input.config.paid.filter(usable);
  return {
    rungs: [
      ...free.map((id) => ({ model: `openrouter/${id}`, free: true })),
      ...paid.map((id) => ({ model: `openrouter/${id}`, free: false })),
    ],
    skipped,
  };
}

export function paidBlockedReason(input: {
  maxCostUsd: number;
  usageAtStart: number;
  usageNow: number;
}): string | undefined {
  if (input.maxCostUsd <= 0) return "paid models disabled by --max-cost-usd 0";
  const spent = input.usageNow - input.usageAtStart;
  return spent >= input.maxCostUsd ? `budget of $${input.maxCostUsd} reached` : undefined;
}
