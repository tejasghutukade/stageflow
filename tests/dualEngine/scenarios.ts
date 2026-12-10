import { stageTimeoutReason } from "../../src/agent/stageTimeout.js";
import type { EnginePipeline } from "../../src/engine/decide.js";
import { okEnvelope } from "../helpers/envelopes.js";
import { answerForGate, type ScriptedGate } from "./gatePrompt.js";
import { basePayloads, functionRouteScenarios, routeIfScenarios } from "./routeScenarios.js";
import type { DualEngineScript, ScenarioStep, ScriptedAttempt, ScriptedRoutes } from "./script.js";

export type Scenario = {
  name: string;
  script: DualEngineScript;
  maxActiveStages?: number;
  steps?: ScenarioStep[];
  routes?: ScriptedRoutes;
  /**
   * The current engine's output validation would fail the stage before its payload
   * reaches routing, so its stages run without `payload_schema`. Real agents cannot
   * send such an envelope; the scripted one can.
   */
  dropOutputSchemas?: boolean;
  /** What the scripted browser's `get url` answers on the current engine, one entry per page open (the last repeats). */
  browserUrls?: string[];
};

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

/**
 * The failing stage is never zero-delay. A stage that starts and fails in zero time
 * races the zero-delay completions around it: the engines record two events at the
 * same instant in different orders, which a real run cannot produce. In "fails first"
 * the failure lands after ORDER_GAP_MS and the siblings after twice that.
 */
function orderedFailureScenarios(failing: string, siblings: string[]): Scenario[] {
  const failsFirst: DualEngineScript = { [failing]: [{ status: "failed", reason: "scripted failure", delayMs: ORDER_GAP_MS }] };
  const failsLast: DualEngineScript = { [failing]: [{ status: "failed", reason: "scripted failure", delayMs: 2 * ORDER_GAP_MS }] };
  for (const sibling of siblings) {
    failsFirst[sibling] = settleAfter(sibling, 2 * ORDER_GAP_MS);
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

const HOME_URL = "https://app.example.test/home/feed";
const LOGIN_URL = "https://app.example.test/login?next=%2Fhome";

const loggedOut = okEnvelope("check", { payload: { logged_in: false, url: LOGIN_URL } });

/** Fixtures whose generated scenarios cannot run (a login stage needs its gate answered), so only the listed ones do. */
const LISTED_SCENARIOS_ONLY = new Set(["browser-human-login"]);

/** Extra scenarios for one fixture, keyed by fixture name. */
export const FIXTURE_SCENARIOS: Record<string, Scenario[]> = {
  "browser-human-login": [
    {
      name: "logged in",
      script: { check: [{ status: "succeeded", envelope: okEnvelope("check", { payload: { logged_in: true, url: HOME_URL } }) }] },
      browserUrls: [HOME_URL],
    },
    {
      name: "logged out, login works",
      script: {
        check: [{ status: "succeeded", envelope: loggedOut }],
        login: [asked([{ gateId: "login-1", kind: "confirm" }], succeeded("login"))],
      },
      browserUrls: [LOGIN_URL, LOGIN_URL, HOME_URL],
    },
    {
      name: "login verify fails once, then repairs",
      script: {
        check: [{ status: "succeeded", envelope: loggedOut }],
        login: [
          asked([{ gateId: "login-1", kind: "confirm" }], {
            status: "verify_failed",
            envelope: okEnvelope("login"),
            reason: "Completion verification failed: logged-in",
            failedChecks: [{ id: "logged-in" }],
          }),
          asked([{ gateId: "login-2", kind: "confirm" }], succeeded("login")),
        ],
      },
      browserUrls: [LOGIN_URL, LOGIN_URL, LOGIN_URL, LOGIN_URL, HOME_URL],
    },
  ],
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
  "diamond-fan-in": [
    {
      name: "retry root clarify",
      script: {
        clarify: [
          { status: "failed", reason: "scripted failure" },
          { status: "succeeded", envelope: okEnvelope("clarify") },
        ],
      },
      steps: [{ op: "retry", stageId: "clarify" }],
    },
    {
      name: "abandon research",
      script: {
        research: [{ status: "hold" }],
        validation: [{ status: "succeeded", envelope: okEnvelope("validation"), delayMs: ORDER_GAP_MS }],
      },
      steps: [{ op: "abandon", stageId: "research" }],
    },
  ],
  "parallel-retry-fanout": [
    {
      name: "retry implementation-plan",
      script: {
        "implementation-plan": [
          { status: "failed", reason: "scripted failure" },
          { status: "succeeded", envelope: okEnvelope("implementation-plan") },
        ],
      },
      steps: [{ op: "retry", stageId: "implementation-plan" }],
    },
  ],
  "verify-repair": [
    {
      name: "verify fails then repairs",
      script: {
        check: [
          {
            status: "verify_failed",
            envelope: okEnvelope("check"),
            reason: "Completion verification failed: marker",
            failedChecks: [{ id: "marker" }],
          },
          { status: "succeeded", envelope: okEnvelope("check") },
        ],
      },
    },
  ],
  "verify-manual": [
    {
      name: "recover after verify fails",
      script: {
        check: [
          {
            status: "verify_failed",
            envelope: okEnvelope("check"),
            reason: "Completion verification failed: marker",
            failedChecks: [{ id: "marker" }],
          },
          { status: "succeeded", envelope: okEnvelope("check") },
        ],
      },
      steps: [{ op: "recover", stageId: "check", action: "retry", guidance: "write the marker" }],
    },
  ],
  "linear-explicit": [
    {
      name: "resume clarify after timeout",
      script: {
        clarify: [
          {
            status: "failed",
            reason: stageTimeoutReason(1000),
            code: "STAGE_TIMEOUT",
            onResume: { status: "succeeded", envelope: okEnvelope("clarify") },
          },
        ],
      },
      steps: [{ op: "resume", stageId: "clarify" }],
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

const sendBackFrom = (id: string, target: string, payload: Record<string, unknown>): ScriptedAttempt => ({
  status: "succeeded",
  envelope: okEnvelope(`${id}-send-back`, { payload, feedback_loop: { action: "send_back", target } }),
});

const continueFrom = (id: string, payload: Record<string, unknown>): ScriptedAttempt => ({
  status: "succeeded",
  envelope: okEnvelope(`${id}-continue`, { payload, feedback_loop: { action: "continue" } }),
});

/**
 * Scenarios for every feedback-loop source: continue at once, send back once then continue,
 * send back past `max_replays`, each operator decision for `wait_for_human`, and a replayed
 * stage that fails once and is retried.
 */
export function feedbackLoopScenarios(pipeline: EnginePipeline): Scenario[] {
  const base = basePayloads(pipeline);
  const out: Scenario[] = [];
  const multiple = pipeline.dag.nodes.filter((n) => n.feedback_loop !== undefined).length > 1;
  for (const node of pipeline.dag.nodes) {
    const policy = node.feedback_loop;
    // With several sources the other source's continue races this one's replay on the current engine
    // (its continue clears every loop's replay context), so only the dedicated scenario below is compared.
    if (policy === undefined || multiple) continue;
    const source = node.id;
    const payload = base[source] ?? {};
    const sendBack = () => sendBackFrom(source, policy.target, payload);
    const proceed = () => continueFrom(source, payload);
    const overMax = (): ScriptedAttempt[] => Array.from({ length: policy.max_replays + 1 }, sendBack);
    const label = `loop ${source}`;
    out.push(
      { name: `${label}: continue at once`, script: { [source]: [proceed()] } },
      { name: `${label}: send back once, then continue`, script: { [source]: [sendBack(), proceed()] } },
      { name: `${label}: send back past max_replays`, script: { [source]: overMax() } },
    );
    if (policy.on_max_replays === "wait_for_human") {
      out.push(
        {
          name: `${label}: parked, extend`,
          script: { [source]: [...overMax(), proceed()] },
          steps: [{ op: "feedback-decide", stageId: source, decision: "extend", reason: "one more replay" }],
        },
        {
          name: `${label}: parked, extend, send back again`,
          script: { [source]: [...overMax(), sendBack()] },
          steps: [{ op: "feedback-decide", stageId: source, decision: "extend" }],
        },
        {
          name: `${label}: parked, continue`,
          script: { [source]: overMax() },
          steps: [{ op: "feedback-decide", stageId: source, decision: "continue" }],
        },
        {
          name: `${label}: parked, abandon`,
          script: { [source]: overMax() },
          steps: [{ op: "feedback-decide", stageId: source, decision: "abandon", reason: "operator abandoned loop" }],
        },
      );
    }
    out.push({
      name: `${label}: ${source} fails during a replay`,
      script: { [source]: [sendBack(), { status: "failed", reason: "scripted failure" }] },
    });
    const replayed = policy.target;
    out.push({
      name: `${label}: replayed ${replayed} fails once, then is retried`,
      script: {
        [source]: [sendBack(), proceed()],
        [replayed]: [succeeded(replayed), { status: "failed", reason: "scripted failure" }, succeeded(replayed)],
      },
      steps: [{ op: "retry", stageId: replayed }],
    });
  }
  const sources = pipeline.dag.nodes.filter((n) => n.feedback_loop !== undefined);
  const [first, second] = sources;
  if (first?.feedback_loop !== undefined && second?.feedback_loop !== undefined) {
    // The second send-back lands while the first loop's replay is still running; the current engine refuses it.
    out.push({
      name: `loops ${first.id} and ${second.id}: second send-back while the first loop is active`,
      script: {
        [first.id]: [
          { ...sendBackFrom(first.id, first.feedback_loop.target, base[first.id] ?? {}), delayMs: ORDER_GAP_MS },
          { ...continueFrom(first.id, base[first.id] ?? {}), delayMs: 5 * ORDER_GAP_MS },
        ],
        [second.id]: [
          { ...sendBackFrom(second.id, second.feedback_loop.target, base[second.id] ?? {}), delayMs: 2 * ORDER_GAP_MS },
          continueFrom(second.id, base[second.id] ?? {}),
        ],
      },
    });
  }
  return out;
}

/**
 * Every fixture gets: all stages succeed; each root stage fails once; each
 * other stage fails once (this covers a fork branch and a join parent in the
 * DAG fixtures); every stage keeping a distinct payload.
 */
export function scenariosFor(fixture: string, pipeline: EnginePipeline): Scenario[] {
  const { nodes } = pipeline.dag;
  const base = basePayloads(pipeline);
  /** Every success from a loop source carries `feedback_loop`; the current engine fails the stage without it. */
  const loopSources = new Set(nodes.filter((n) => n.feedback_loop !== undefined).map((n) => n.id));
  const successFor = (id: string, payload: Record<string, unknown>): ScriptedAttempt => ({
    status: "succeeded",
    envelope: okEnvelope(id, {
      payload,
      ...(loopSources.has(id) ? { feedback_loop: { action: "continue" as const } } : {}),
    }),
  });
  const withBase = (script: DualEngineScript): DualEngineScript => {
    const out: DualEngineScript = {};
    for (const id of loopSources) out[id] = [successFor(id, base[id] ?? {})];
    for (const [id, payload] of Object.entries(base)) out[id] = [successFor(id, payload)];
    return { ...out, ...script };
  };
  if (LISTED_SCENARIOS_ONLY.has(fixture)) return FIXTURE_SCENARIOS[fixture] ?? [];
  const scenarios: Scenario[] = [{ name: "all succeed", script: withBase({}) }];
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
      script: withBase({ [node.id]: failOnce() }),
    });
  }
  scenarios.push({
    name: "payloads are kept",
    script: Object.fromEntries(
      nodes.map((n) => [
        n.id,
        [successFor(n.id, { ...base[n.id], stage: n.id })],
      ]),
    ),
  });
  const all = [
    ...scenarios,
    ...routeIfScenarios(pipeline),
    ...functionRouteScenarios(pipeline),
    ...feedbackLoopScenarios(pipeline),
    ...(FIXTURE_SCENARIOS[fixture] ?? []),
  ];
  return loopSources.size === 0 ? all : all.map((scenario) => ({ ...scenario, script: continuingLoopSources(scenario.script, loopSources) }));
}

/** A success from a loop source that names no action gets `continue`: the current engine fails it otherwise. */
function continuingLoopSources(script: DualEngineScript, loopSources: ReadonlySet<string>): DualEngineScript {
  const out: DualEngineScript = { ...script };
  for (const id of loopSources) {
    const attempts = out[id];
    if (attempts === undefined) {
      out[id] = [{ status: "succeeded", envelope: okEnvelope(id, { feedback_loop: { action: "continue" as const } }) }];
      continue;
    }
    out[id] = attempts.map((attempt) =>
      attempt.status === "succeeded" && attempt.envelope.feedback_loop === undefined
        ? { ...attempt, envelope: { ...attempt.envelope, feedback_loop: { action: "continue" as const } } }
        : attempt,
    );
  }
  return out;
}
