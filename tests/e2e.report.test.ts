import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { exitCodeFor, renderBrief, Writer, type ScenarioResult } from "../e2e/lib/report.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "e2e-report-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const result = (id: string, verdict: ScenarioResult["verdict"], extra: Partial<ScenarioResult> = {}): ScenarioResult => ({
  id,
  title: id,
  tier: 2,
  verdict,
  attempts: [],
  durationMs: 1,
  runIds: [],
  evidence: [],
  ...extra,
});

describe("report", () => {
  it("names each failure with its evidence file and never writes a secret", () => {
    const writer = new Writer(tmp, ["sk-secret"]);
    const evidence = writer.write("evidence/x/container.log", "auth sk-secret rejected");
    const brief = renderBrief({
      standing: "## Your checks",
      report: {
        startedAt: "now",
        suite: "full",
        commit: "abc",
        models: { rungs: [], skipped: [] },
        spentUsd: 0,
        scenarios: [result("ok", "pass"), result("x", "fail", { reason: "boom sk-secret", evidence: [evidence] })],
      },
    });
    const written = readFileSync(writer.write("AGENT.md", brief), "utf8");
    expect(written).toContain("`x` (fail)");
    expect(written).toContain(evidence);
    expect(existsSync(evidence)).toBe(true);
    expect(written + readFileSync(evidence, "utf8")).not.toContain("sk-secret");
  });

  it("exits 1 for a failure, 3 for anything unproven and 0 otherwise", () => {
    expect(exitCodeFor([result("a", "pass")])).toBe(0);
    expect(exitCodeFor([result("a", "inconclusive")])).toBe(3);
    expect(exitCodeFor([result("a", "skipped")])).toBe(3);
    expect(exitCodeFor([result("a", "inconclusive"), result("b", "fail")])).toBe(1);
  });
});
