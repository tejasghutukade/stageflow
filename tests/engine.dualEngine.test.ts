import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { unsupportedEngineFeatures } from "../src/engine/support.js";
import { compareRuns, type Difference, type NormalisedRun } from "./dualEngine/compare.js";
import divergences from "./dualEngine/divergences.json" with { type: "json" };
import { isPreRunRejection, loadFixture, runOnCurrentEngine, runOnNewEngine } from "./dualEngine/runners.js";
import { scenariosFor } from "./dualEngine/scenarios.js";
import { PIPELINES_DIR, REPO_ROOT } from "./helpers/fixturePaths.js";

type Divergence = { fields: string[]; reason: string; issue: number; allowAgree?: boolean };
const known = divergences as Record<string, Divergence>;

/** The scripted next executor does not run verify. The real executor does, so these are not product divergences. */
const SCRIPTED_VERIFY: Record<string, Divergence> = {
  "home-path-absolute-verify/all succeed": {
    fields: ["stages.home-path-verify.envelope", "stages.home-path-verify.final", "status"],
    reason: "scripted executor skips verify",
    issue: 167,
  },
  "home-path-absolute-verify/payloads are kept": {
    fields: ["stages.home-path-verify.envelope", "stages.home-path-verify.final", "status"],
    reason: "scripted executor skips verify",
    issue: 167,
  },
  "home-path-checkout-env/all succeed": {
    fields: ["stages.home-path-ok.envelope", "stages.home-path-ok.final", "status"],
    reason: "scripted executor skips verify",
    issue: 167,
  },
  "home-path-checkout-env/payloads are kept": {
    fields: ["stages.home-path-ok.envelope", "stages.home-path-ok.final", "status"],
    reason: "scripted executor skips verify",
    issue: 167,
  },
  "home-path-other-absolute/all succeed": {
    fields: ["stages.other-abs.envelope", "stages.other-abs.final", "status"],
    reason: "scripted executor skips verify",
    issue: 167,
  },
  "home-path-other-absolute/payloads are kept": {
    fields: ["stages.other-abs.envelope", "stages.other-abs.final", "status"],
    reason: "scripted executor skips verify",
    issue: 167,
  },
};
const compared = { ...SCRIPTED_VERIFY, ...known };

type Row = { fixture: string; scenario: string; result: string };
const rows: Row[] = [];

const fixtures = readdirSync(PIPELINES_DIR)
  .filter((f) => f.endsWith(".pipeline.yaml") && !f.includes("illegal"))
  .map((f) => f.replace(/\.pipeline\.yaml$/, ""))
  .sort();

describe("dual engine: both engines agree on every fixture", () => {
  for (const fixture of fixtures) {
    it(fixture, async () => {
      let pipeline;
      try {
        pipeline = await loadFixture(fixture);
      } catch {
        rows.push({ fixture, scenario: "*", result: "unsupported(does not load)" });
        return;
      }
      const unsupported = unsupportedEngineFeatures(pipeline);
      if (unsupported.length > 0) {
        rows.push({ fixture, scenario: "*", result: `unsupported(${unsupported.join(",")})` });
        return;
      }
      const failures: string[] = [];
      const scenarios = scenariosFor(fixture, pipeline);
      for (const key of Object.keys(compared)) {
        const [listedFixture, ...rest] = key.split("/");
        if (listedFixture === fixture && !scenarios.some((s) => s.name === rest.join("/"))) {
          failures.push(`${key}: no such scenario, remove it`);
        }
      }
      for (const scenario of scenarios) {
        const ceiling = scenario.maxActiveStages ?? 8;
        let current: NormalisedRun;
        try {
          current = await runOnCurrentEngine(fixture, pipeline, scenario.script, ceiling, scenario.steps, {
            ...(scenario.routes !== undefined ? { routes: scenario.routes } : {}),
            ...(scenario.dropOutputSchemas === true ? { dropOutputSchemas: true } : {}),
            ...(scenario.browserUrls !== undefined ? { browserUrls: scenario.browserUrls } : {}),
          });
        } catch (error) {
          if (!isPreRunRejection(error)) throw error;
          rows.push({ fixture, scenario: "*", result: "unsupported(rejected by the current engine with the sample task)" });
          return;
        }
        const next = await runOnNewEngine(pipeline, scenario.script, ceiling, scenario.steps, scenario.routes);
        const diffs = compareRuns(current, next);
        const key = `${fixture}/${scenario.name}`;
        const listed = compared[key];
        let result: string;
        const differing = diffs.map((d) => d.field).sort();
        if (diffs.length === 0) {
          result = "agree";
          if (listed !== undefined && listed.allowAgree !== true) {
            failures.push(`${key}: stale divergence, remove it`);
          }
        } else if (
          listed !== undefined &&
          JSON.stringify(differing) === JSON.stringify([...listed.fields].sort())
        ) {
          result = "diverge(listed)";
        } else {
          result = "diverge";
          failures.push(`${key}: ${JSON.stringify(diffs)}`);
        }
        rows.push({ fixture, scenario: scenario.name, result });
      }
      expect(failures).toEqual([]);
    }, 60_000);
  }

  it("lists no divergence for a fixture or scenario that does not exist", () => {
    for (const key of Object.keys(known)) {
      const [fixture] = key.split("/");
      expect(fixtures, `${key}: unknown fixture`).toContain(fixture);
    }
  });

  afterAll(() => {
    const dir = path.join(REPO_ROOT, "test-results");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "dual-engine.json"), `${JSON.stringify(rows, null, 2)}\n`);
    const byFixture = new Map<string, Row[]>();
    for (const row of rows) byFixture.set(row.fixture, [...(byFixture.get(row.fixture) ?? []), row]);
    const lines = [...byFixture].map(([fixture, list]) => {
      if (list[0]!.scenario === "*") return `${fixture}: ${list[0]!.result}`;
      const counts = new Map<string, number>();
      for (const r of list) counts.set(r.result, (counts.get(r.result) ?? 0) + 1);
      return `${fixture}: ${[...counts].map(([k, n]) => `${n} ${k}`).join(", ")}`;
    });
    console.log(`dual-engine report\n${lines.join("\n")}`);
  });
});
