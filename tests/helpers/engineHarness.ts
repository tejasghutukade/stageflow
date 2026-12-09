import { loadPipeline } from "../../src/config/loadPipeline.js";
import type { EnginePipeline } from "../../src/engine/decide.js";
import {
  runEngine,
  type RouteFunctionPort,
  type RouteSelection,
  type StageExecutorPort,
} from "../../src/engine/engineLoop.js";
import type { RunEventStore } from "../../src/engine/eventStore.js";
import type { StoredRunEvent } from "../../src/engine/events.js";
import { createMemoryRunEventStore, type MemoryRunEventStore } from "../../src/engine/memoryRunEventStore.js";
import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import { buildPipelineDagSnapshotFromLoaded } from "../../src/runstore/pipelineDagSnapshot.js";
import type { StageEnvelope } from "../../src/types/envelope.js";
import { FIXTURES_ROOT, pipelinePath } from "./fixturePaths.js";

export async function loadEnginePipeline(fixture: string): Promise<EnginePipeline> {
  const loaded = await loadPipeline(pipelinePath(fixture), { cwd: FIXTURES_ROOT });
  return { dag: buildPipelineDagSnapshotFromLoaded(loaded) };
}

export function fixedClock(start = "2026-01-01T00:00:00.000Z"): () => string {
  let tick = Date.parse(start);
  return () => {
    const iso = new Date(tick).toISOString();
    tick += 1000;
    return iso;
  };
}

export function okEnvelope(summary: string): StageEnvelope {
  return { status: "success", summary, artifacts: [] };
}

export type ScriptedOutcome =
  | "ok"
  /** Succeeds with this envelope payload. */
  | { payload: Record<string, unknown> }
  | { fail: string; code?: string }
  | "throw"
  /** The call never settles, as if the host died mid-attempt. */
  | "hang";

export type ScriptedExecutorOptions = {
  /** Outcome per stage instance: one entry, or one per attempt (attempt 1 first). Default "ok". */
  outcomes?: Record<string, ScriptedOutcome | ScriptedOutcome[]>;
  /** Milliseconds an attempt takes, per stage instance. Default 0. */
  delayMs?: Record<string, number>;
};

export type ScriptedExecutor = StageExecutorPort & {
  calls: Array<{ stageInstanceId: string; attempt: number }>;
  resumes: Array<{ stageInstanceId: string; attempt: number }>;
  /** Calls that settled with a result or a throw (a hung call never counts). */
  completed: string[];
  hung: number;
  aborted: string[];
  maxConcurrent: number;
};

export function scriptedExecutor(options: ScriptedExecutorOptions = {}): ScriptedExecutor {
  let concurrent = 0;
  const executor: ScriptedExecutor = {
    calls: [],
    resumes: [],
    completed: [],
    hung: 0,
    aborted: [],
    maxConcurrent: 0,
    async runAttempt({ stageInstanceId, attempt, signal }) {
      executor.calls.push({ stageInstanceId, attempt });
      concurrent += 1;
      executor.maxConcurrent = Math.max(executor.maxConcurrent, concurrent);
      try {
        const scripted = options.outcomes?.[stageInstanceId] ?? "ok";
        const outcome = Array.isArray(scripted) ? (scripted[attempt - 1] ?? "ok") : scripted;
        if (outcome === "hang") {
          executor.hung += 1;
          return await new Promise<never>(() => undefined);
        }
        const delay = options.delayMs?.[stageInstanceId] ?? 0;
        const cancelled = await new Promise<boolean>((resolve) => {
          if (signal.aborted) return resolve(true);
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve(false);
          }, delay);
          const onAbort = () => {
            clearTimeout(timer);
            resolve(true);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
        if (cancelled) {
          executor.aborted.push(stageInstanceId);
          return { status: "failed" as const, reason: "aborted", code: "CANCELLED" };
        }
        executor.completed.push(stageInstanceId);
        if (outcome === "throw") throw new Error("boom");
        if (outcome === "ok") {
          return { status: "succeeded" as const, envelope: okEnvelope(`${stageInstanceId} done`) };
        }
        if ("payload" in outcome) {
          return {
            status: "succeeded" as const,
            envelope: { ...okEnvelope(`${stageInstanceId} done`), payload: outcome.payload },
          };
        }
        return {
          status: "failed" as const,
          reason: outcome.fail,
          ...(outcome.code !== undefined ? { code: outcome.code } : {}),
        };
      } finally {
        concurrent -= 1;
      }
    },
    async resumeAttempt({ stageInstanceId, attempt }) {
      executor.resumes.push({ stageInstanceId, attempt });
      return { status: "failed" as const, reason: "resume was not scripted" };
    },
  };
  return executor;
}

export type ScriptedRoutePort = RouteFunctionPort & {
  calls: Array<{ stageInstanceId: string; attempt: number; children: string[] }>;
};

/** A routing port that answers per stage, one entry per call; a stage with none selects every child. */
export function scriptedRoutePort(
  answers: Record<string, Array<RouteSelection | "throw">> = {},
): ScriptedRoutePort {
  const counts = new Map<string, number>();
  const port: ScriptedRoutePort = {
    calls: [],
    async select({ stageInstanceId, attempt, children }) {
      port.calls.push({ stageInstanceId, attempt, children: children.map((child) => child.id) });
      const index = counts.get(stageInstanceId) ?? 0;
      counts.set(stageInstanceId, index + 1);
      const answer = answers[stageInstanceId]?.[index];
      if (answer === "throw") throw new Error("route port boom");
      return answer ?? { status: "selected", nextStageIds: children.map((child) => child.id) };
    },
  };
  return port;
}

export type ScenarioResult = {
  status: "succeeded" | "failed" | "cancelled" | "waiting" | "recovery_pending";
  events: StoredRunEvent[];
  executor: ScriptedExecutor;
  store: MemoryRunEventStore;
};

export function newRunStore(runId = "run-1"): { store: MemoryRunEventStore; runId: string } {
  const store = createMemoryRunEventStore();
  store.registerRun(LOCAL_OWNER, runId);
  return { store, runId };
}

export async function runScenario(input: {
  pipeline: EnginePipeline;
  executor?: ScriptedExecutor;
  routes?: RouteFunctionPort;
  maxActiveStages?: number;
  signal?: AbortSignal;
  store?: MemoryRunEventStore;
  runId?: string;
  skipGates?: boolean;
}): Promise<ScenarioResult> {
  const runId = input.runId ?? "run-1";
  const store = input.store ?? newRunStore(runId).store;
  const executor = input.executor ?? scriptedExecutor();
  const { status } = await runEngine({
    owner: LOCAL_OWNER,
    runId,
    pipeline: input.pipeline,
    pipelineId: "fixture",
    revision: null,
    store: store as RunEventStore,
    executor,
    ...(input.routes !== undefined ? { routes: input.routes } : {}),
    clock: fixedClock(),
    maxActiveStages: input.maxActiveStages ?? 8,
    signal: input.signal ?? new AbortController().signal,
    skipGates: input.skipGates === true,
  });
  const events = await store.read(LOCAL_OWNER, runId);
  return { status, events, executor, store };
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export type LogSummary = {
  ran: string[];
  skipped: string[];
  neverStarted: string[];
  maxConcurrent: number;
};

/** What a log says happened, with stage ids sorted. */
export function summarizeLog(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): LogSummary {
  const started = new Set<string>();
  const skipped = new Set<string>();
  let running = 0;
  let maxConcurrent = 0;
  for (const { event } of events) {
    if (event.type === "AttemptStarted") {
      started.add(event.stageInstanceId);
      running += 1;
      maxConcurrent = Math.max(maxConcurrent, running);
    } else if (event.type === "AttemptSucceeded" || event.type === "AttemptFailed") {
      running -= 1;
    } else if (event.type === "StageSkipped") {
      skipped.add(event.stageInstanceId);
    }
  }
  const all = pipeline.dag.nodes.map((n) => n.id);
  return {
    ran: [...started].sort(),
    skipped: [...skipped].sort(),
    neverStarted: all.filter((id) => !started.has(id) && !skipped.has(id)).sort(),
    maxConcurrent,
  };
}

/** Every parent's AttemptSucceeded precedes its child's StageScheduled. */
export function orderingViolations(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): string[] {
  const succeededAt = new Map<string, number>();
  const scheduledAt = new Map<string, number>();
  events.forEach(({ event }, index) => {
    if (event.type === "AttemptSucceeded") succeededAt.set(event.stageInstanceId, index);
    if (event.type === "StageScheduled" && !scheduledAt.has(event.stageInstanceId)) {
      scheduledAt.set(event.stageInstanceId, index);
    }
  });
  const violations: string[] = [];
  for (const node of pipeline.dag.nodes) {
    const at = scheduledAt.get(node.id);
    if (at === undefined) continue;
    for (const edge of node.needsEdges) {
      const parentAt = succeededAt.get(edge.id);
      if (parentAt === undefined || parentAt > at) violations.push(`${edge.id} -> ${node.id}`);
    }
  }
  return violations;
}

export async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
