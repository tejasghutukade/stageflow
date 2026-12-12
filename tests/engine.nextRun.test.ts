import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { unsupportedEngineFeatures } from "../src/engine/support.js";
import { compareRuns } from "./dualEngine/compare.js";
import divergences from "./dualEngine/divergences.json" with { type: "json" };
import { isPreRunRejection, loadFixture, runOnCurrentEngine, runOnNextEngine } from "./dualEngine/runners.js";
import { scenariosFor } from "./dualEngine/scenarios.js";
import { PIPELINES_DIR } from "./helpers/fixturePaths.js";

type Divergence = { fields: string[]; reason: string; issue: number; allowAgree?: boolean };
const known = divergences as Record<string, Divergence>;

const fixtures = readdirSync(PIPELINES_DIR)
  .filter((file) => file.endsWith(".pipeline.yaml") && !file.includes("illegal"))
  .map((file) => file.replace(/\.pipeline\.yaml$/, ""))
  .sort();

describe("SF_ENGINE=next runs fixtures through RunManager", () => {
  for (const fixture of fixtures) {
    it(fixture, async () => {
      let pipeline;
      try {
        pipeline = await loadFixture(fixture);
      } catch {
        return;
      }
      if (unsupportedEngineFeatures(pipeline).length > 0) return;
      const failures: string[] = [];
      for (const scenario of scenariosFor(fixture, pipeline)) {
        const ceiling = scenario.maxActiveStages ?? 8;
        const extras = {
          ...(scenario.routes !== undefined ? { routes: scenario.routes } : {}),
          ...(scenario.dropOutputSchemas === true ? { dropOutputSchemas: true } : {}),
          ...(scenario.browserUrls !== undefined ? { browserUrls: scenario.browserUrls } : {}),
        };
        let current;
        try {
          current = await runOnCurrentEngine(fixture, pipeline, scenario.script, ceiling, scenario.steps, extras);
        } catch (error) {
          if (!isPreRunRejection(error)) throw error;
          return;
        }
        const next = await runOnNextEngine(fixture, pipeline, scenario.script, ceiling, scenario.steps, extras);
        const diffs = compareRuns(current, next);
        const key = `${fixture}/${scenario.name}`;
        const listed = known[key];
        const differing = diffs.map((diff) => diff.field).sort();
        if (diffs.length === 0) {
          if (listed !== undefined && listed.allowAgree !== true) {
            failures.push(`${key}: stale divergence, remove it`);
          }
        } else if (
          listed === undefined ||
          JSON.stringify(differing) !== JSON.stringify([...listed.fields].sort())
        ) {
          failures.push(`${key}: ${JSON.stringify(diffs)}`);
        }
      }
      expect(failures).toEqual([]);
    }, 90_000);
  }
});
