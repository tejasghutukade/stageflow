import type { EnginePipeline } from "../../src/engine/decide.js";
import { okEnvelope } from "../helpers/envelopes.js";
import { answerForGate, type ScriptedGate } from "./gatePrompt.js";
import type { DualEngineScript, ScriptedAttempt } from "./script.js";

export type Scenario = { name: string; script: DualEngineScript; maxActiveStages?: number };

export const failOnce = (reason = "scripted failure"): DualEngineScript[string] => [{ status: "failed", reason }];

/** Gap between ordered completions; well above the old engine's 25 ms scheduler tick; slow machines need room to record the failure. */
export const ORDER_GAP_MS = 300;

/**
 * Stages whose failure races a running sibling or that sibling's child. The plain
 * "<stage> fails" scenario is replaced by two with explicit completion order.
 * Maps fixture to failing stage to the siblings running beside it.
 */
const ORDERED_FAILURES: Record<string, Record<string, string[]>> = {
  "parallel-track-fanout": {
    "improve-a": ["improve-b", "improve-c"],
    "improve-b": ["improve-a", "improve-c"],
    "improve-c": ["improve-a", "improve-b"],
    "report-a": ["report-b", "report-c"],
    "report-b": ["report-a", "report-c"],
  },
  "two-sequential-forks-join": { "branch-a": ["branch-b"], "branch-b": ["branch-a"] },
  "fork-route-cascade": { "design-doc": ["implementation-plan"] },
  "parallel-retry-fanout": { "implementation-plan": ["design-doc"] },
};

const settleAfter = (stageId: string, delayMs: number): DualEngineScript[string] =>
  delayMs === 0
    ? [{ status: "succeeded", envelope: okEnvelope(stageId) }]
    : [{ status: "succeeded", envelope: okEnvelope(stageId), delayMs }];

function orderedFailureScenarios(failing: string, siblings: string[]): Scenario[] {
  const failsFirst: DualEngineScript = { [failing]: failOnce() };
  const failsLast: DualEngineScript = { [failing]: [{ status: "failed", reason: "scripted failure", delayMs: 2 * ORDER_GAP_MS }] };
  for (const sibling of siblings) {
    failsFirst[sibling] = settleAfter(sibling, ORDER_GAP_MS);
    failsLast[sibling] = settleAfter(sibling, 0);
  }
  return [
    { name: `${failing} fails first`, script: failsFirst },
    { name: `${failing} fails last`, script: failsLast },
  ];
}

function asked(gates: ScriptedGate[], then: ScriptedAttempt, answers?: unknown[]): ScriptedAttempt {
  return {
    status: "waiting",
    gates,
    answers: answers ?? gates.map((gate) => answerForGate(gate)),
    then,
  };
}

function succeeded(stageId: string): ScriptedAttempt {
  return { status: "succeeded", envelope: okEnvelope(stageId) };
}

/** One gate at a time, each answered before the next opens. */
function askEach(stageId: string, gates: ScriptedGate[]): ScriptedAttempt {
  return gates.reduceRight<ScriptedAttempt>((then, gate) => asked([gate], then), succeeded(stageId));
}

/** Extra scenarios for one fixture, keyed by fixture name. */
export const FIXTURE_SCENARIOS: Record<string, Scenario[]> = {
  "parallel-five-fork": [{ name: "ceiling 2", script: {}, maxActiveStages: 2 }],
  "two-sequential-forks-join": [{ name: "ceiling 1", script: {}, maxActiveStages: 1 }],
  "hitl-four-kinds-proving": [
    {
      name: "each kind asks",
      script: {
        "hitl-four-kinds": [
          askEach("hitl-four-kinds", [
            { gateId: "free-text-name", kind: "free_text" },
            { gateId: "confirm-name", kind: "confirm" },
            { gateId: "multi-intake", kind: "multi_question" },
            { gateId: "artifact-summary", kind: "artifact_backed" },
          ]),
        ],
      },
    },
    {
      name: "two gates then emit",
      script: {
        "hitl-four-kinds": [
          asked(
            [
              { gateId: "q1", kind: "free_text" },
              { gateId: "q2", kind: "confirm" },
            ],
            succeeded("hitl-four-kinds"),
          ),
        ],
      },
    },
  ],
  "parallel-hitl-multi-wait": [
    {
      name: "siblings wait",
      script: {
        "branch-a": [asked([{ gateId: "a", kind: "free_text" }], succeeded("branch-a"))],
        "branch-b": [asked([{ gateId: "b", kind: "free_text" }], succeeded("branch-b"))],
      },
    },
  ],
  "parallel-hitl-fork": [
    {
      name: "each stage asks",
      script: {
        clarify: [asked([{ gateId: "clarify-q", kind: "free_text" }], succeeded("clarify"))],
        "design-doc": [asked([{ gateId: "design-q", kind: "free_text" }], succeeded("design-doc"))],
        "implementation-plan": [
          asked([{ gateId: "plan-q", kind: "free_text" }], succeeded("implementation-plan")),
        ],
      },
    },
  ],
  "plan-review-proving": [
    {
      name: "reject then accept",
      script: {
        "plan-review": [
          asked(
            [{ gateId: "plan-1", kind: "artifact_backed" }],
            asked([{ gateId: "plan-2", kind: "artifact_backed" }], succeeded("plan-review")),
            [answerForGate({ gateId: "plan-1", kind: "artifact_backed" }, "reject")],
          ),
        ],
      },
    },
  ],
};

/**
 * Every fixture gets: all stages succeed; each root stage fails once; each
 * other stage fails once (this covers a fork branch and a join parent in the
 * DAG fixtures); every stage keeping a distinct payload.
 */
export function scenariosFor(fixture: string, pipeline: EnginePipeline): Scenario[] {
  const { nodes } = pipeline.dag;
  const scenarios: Scenario[] = [{ name: "all succeed", script: {} }];
  const ordered = ORDERED_FAILURES[fixture] ?? {};
  for (const node of nodes) {
    const root = node.needsEdges.length === 0;
    const siblings = ordered[node.id];
    if (siblings !== undefined) {
      scenarios.push(...orderedFailureScenarios(node.id, siblings));
      continue;
    }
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
