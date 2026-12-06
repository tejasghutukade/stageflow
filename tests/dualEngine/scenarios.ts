import type { EnginePipeline } from "../../src/engine/decide.js";
import { okEnvelope } from "../helpers/envelopes.js";
import type { DualEngineScript } from "./script.js";

export type Scenario = { name: string; script: DualEngineScript; maxActiveStages?: number };

export const failOnce = (reason = "scripted failure"): DualEngineScript[string] => [{ status: "failed", reason }];

/** Extra scenarios for one fixture, keyed by fixture name. */
export const FIXTURE_SCENARIOS: Record<string, Scenario[]> = {
  "parallel-five-fork": [{ name: "ceiling 2", script: {}, maxActiveStages: 2 }],
  "two-sequential-forks-join": [{ name: "ceiling 1", script: {}, maxActiveStages: 1 }],
};

/**
 * Every fixture gets: all stages succeed; each root stage fails once; each
 * other stage fails once (this covers a fork branch and a join parent in the
 * DAG fixtures); every stage keeping a distinct payload.
 */
export function scenariosFor(fixture: string, pipeline: EnginePipeline): Scenario[] {
  const { nodes } = pipeline.dag;
  const scenarios: Scenario[] = [{ name: "all succeed", script: {} }];
  for (const node of nodes) {
    const root = node.needsEdges.length === 0;
    scenarios.push({
      name: root ? `root ${node.id} fails` : `${node.id} fails`,
      script: { [node.id]: failOnce() },
    });
  }
  scenarios.push({
    name: "payloads are kept",
    script: Object.fromEntries(
      nodes.map((n) => [
        n.id,
        [{ status: "succeeded" as const, envelope: okEnvelope(n.id, { payload: { stage: n.id } }) }],
      ]),
    ),
  });
  return [...scenarios, ...(FIXTURE_SCENARIOS[fixture] ?? [])];
}
