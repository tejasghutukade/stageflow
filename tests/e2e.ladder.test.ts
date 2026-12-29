import { describe, expect, it } from "vitest";
import { buildRungs, paidBlockedReason } from "../e2e/lib/ladder.js";

const listed = (id: string, extra: object = {}) => ({ id, supported_parameters: ["tools"], ...extra });
const config = { free: ["a:free", "gone:free", "notools:free", "old:free", "b:free", "c:free"], paid: ["cheap", "second"] };
const models = [
  listed("a:free"),
  { id: "notools:free", supported_parameters: ["temperature"] },
  listed("old:free", { expiration_date: "2026-01-01" }),
  listed("b:free"),
  listed("c:free"),
  listed("cheap"),
  listed("second"),
];
const now = new Date("2026-06-01T00:00:00Z");

describe("buildRungs", () => {
  it("keeps two usable free models ahead of the paid ones and names the skipped ones", () => {
    const { rungs, skipped } = buildRungs({ config, models, freeRemaining: 500, now });
    expect(rungs.map((r) => r.model)).toEqual([
      "openrouter/a:free",
      "openrouter/b:free",
      "openrouter/cheap",
      "openrouter/second",
    ]);
    expect(skipped.map((s) => s.model)).toEqual(["gone:free", "notools:free", "old:free"]);
  });

  it("starts on the first paid model when the free quota is used up", () => {
    const { rungs } = buildRungs({ config, models, freeRemaining: 0, now });
    expect(rungs.map((r) => r.model)).toEqual(["openrouter/cheap", "openrouter/second"]);
  });
});

describe("paidBlockedReason", () => {
  it("blocks at the cap and when paid use is disabled", () => {
    expect(paidBlockedReason({ maxCostUsd: 0.5, usageAtStart: 1, usageNow: 1.4 })).toBeUndefined();
    expect(paidBlockedReason({ maxCostUsd: 0.5, usageAtStart: 1, usageNow: 1.5 })).toMatch(/budget/);
    expect(paidBlockedReason({ maxCostUsd: 0, usageAtStart: 0, usageNow: 0 })).toMatch(/disabled/);
  });
});
