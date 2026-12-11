import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decide, effectiveDag, foldRunState, type EnginePipeline } from "../src/engine/decide.js";
import { runEngine, type StageExecutorPort } from "../src/engine/engineLoop.js";
import type { RunEvent, StoredRunEvent } from "../src/engine/events.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import { newEngineLog } from "./dualEngine/runners.js";
import { cloneItems, scenariosFor } from "./dualEngine/scenarios.js";
import { deepFreeze, fixedClock, loadEnginePipeline, okEnvelope } from "./helpers/engineHarness.js";

const fixtures = [
  "clone-chain-smallest",
  "clone-chain-parallel",
  "clone-chain-sequential",
  "clone-chain-cap-1",
  "clone-chain-two-disjoint",
  "clone-chain-after-chain",
  "clone-chain-join-outbound",
  "clone-chain-loop-from-join",
];

/** Rules every Clone Chain log keeps, whatever the scenario. */
function cloneInvariants(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): string[] {
  const violations: string[] = [];
  const mintedAt = new Map<string, number>();
  const mintsPerAttempt = new Map<string, number>();
  const succeededAt = new Map<string, number>();
  events.forEach(({ event }, index) => {
    if (event.type === "InstancesMinted") {
      const key = `${event.emitterId}#${event.emitterAttempt}`;
      mintsPerAttempt.set(key, (mintsPerAttempt.get(key) ?? 0) + 1);
      for (const id of event.instanceIds) mintedAt.set(id, index);
    }
    if (event.type === "AttemptSucceeded") succeededAt.set(event.stageInstanceId, index);
  });
  for (const [key, count] of mintsPerAttempt) if (count !== 1) violations.push(`${key} minted ${count} times`);
  const dag = effectiveDag(pipeline, events);
  events.forEach(({ event }, index) => {
    if (event.type !== "StageScheduled") return;
    const node = dag.nodes.find((n) => n.id === event.stageInstanceId);
    if (node?.definition_id !== undefined && node.definition_id !== node.id) {
      const at = mintedAt.get(node.id);
      if (at === undefined || at > index) violations.push(`${node.id} scheduled before it was minted`);
      const emitter = dag.nodes.find((n) => n.id === node.needs);
      if (emitter?.clone_mode === "sequential" && event.attempt === 1) {
        const cohort = events.flatMap(({ event: e }) => (e.type === "InstancesMinted" && e.instanceIds.includes(node.id) ? [e.instanceIds] : []))[0] ?? [];
        const position = cohort.indexOf(node.id);
        const before = position > 0 ? cohort[position - 1] : undefined;
        if (before !== undefined && (succeededAt.get(before) ?? Infinity) > index) violations.push(`${node.id} scheduled before ${before} succeeded`);
      }
    }
  });
  return violations;
}

describe("Clone Chains through the engine loop", () => {
  for (const fixture of fixtures) {
    it(`${fixture}: keeps the clone rules and the purity of decide on every prefix of each harness scenario`, async () => {
      const pipeline = await loadEnginePipeline(fixture);
      for (const scenario of scenariosFor(fixture, pipeline)) {
        const { events } = await newEngineLog(pipeline, scenario.script, scenario.maxActiveStages ?? 8, scenario.steps);
        expect(cloneInvariants(pipeline, events), `${fixture}/${scenario.name}`).toEqual([]);
        const frozen = deepFreeze(structuredClone(events));
        deepFreeze(pipeline);
        for (let n = 0; n <= frozen.length; n += 1) {
          const prefix = frozen.slice(0, n);
          expect(decide(pipeline, prefix), `${fixture}/${scenario.name} prefix ${n}`).toEqual(decide(pipeline, prefix));
        }
        expect(frozen).toEqual(events);
      }
    }, 120_000);
  }

  it("mints a second cohort when the Join sends back, supersedes nothing that succeeded, and runs the Join on the new cohort", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-loop-from-join");
    const scenario = scenariosFor("clone-chain-loop-from-join", pipeline).find((s) => s.name.includes("send back once"))!;
    const { status, events } = await newEngineLog(pipeline, scenario.script, 8);
    expect(status).toBe("succeeded");
    const mints = events.flatMap(({ event }) => (event.type === "InstancesMinted" ? [event] : []));
    expect(mints.map((m) => [m.emitterAttempt, m.instanceIds])).toEqual([
      [1, ["handle-item~1", "handle-item~2", "handle-item~3"]],
      [2, ["handle-item~4", "handle-item~5", "handle-item~6"]],
    ]);
    expect(events.filter(({ event }) => event.type === "StageSkipped")).toEqual([]);
    const gatherRuns = events.filter(({ event }) => event.type === "AttemptStarted" && event.stageInstanceId === "gather");
    expect(gatherRuns).toHaveLength(2);
    const folded = foldRunState(events);
    expect(folded.instances.get("gather")?.state).toBe("succeeded");
    expect(folded.cohorts.map((c) => c.generationId)).toEqual(["emit-items:1", "emit-items:2"]);
  });
});

describe("Clone Chains survive a restart", () => {
  it("does not mint again and finishes the run after a stop with an instance running", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-clone-"));
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    try {
      const first = new SqliteRunStore(root);
      await first.createRun({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipelineId: "clone-chain-parallel",
        taskYaml: "id: sample\ngoal: g\n",
        catalogRevision: null,
      });
      const at = "2026-01-01T00:00:00.000Z";
      const instances = ["handle-item~1", "handle-item~2", "handle-item~3"];
      const log: RunEvent[] = [
        { type: "RunStarted", pipelineId: "clone-chain-parallel", revision: null, dag: pipeline.dag },
        { type: "StageScheduled", stageInstanceId: "emit-items", attempt: 1 },
        { type: "AttemptStarted", stageInstanceId: "emit-items", attempt: 1 },
        {
          type: "AttemptSucceeded",
          stageInstanceId: "emit-items",
          attempt: 1,
          envelope: { ...okEnvelope("emit"), payload: { items: cloneItems(3) } },
        },
        { type: "InstancesMinted", emitterId: "emit-items", emitterAttempt: 1, catalogChildId: "handle-item", instanceIds: instances },
        { type: "StageScheduled", stageInstanceId: "handle-item~1", attempt: 1 },
        { type: "AttemptStarted", stageInstanceId: "handle-item~1", attempt: 1 },
      ];
      await first.runEvents.append(
        LOCAL_OWNER,
        "run-1",
        0,
        log.map((event) => ({ at, event })),
      );
      await first.close();

      const second = new SqliteRunStore(root);
      const calls: string[] = [];
      const executor: StageExecutorPort = {
        async runAttempt({ stageInstanceId }) {
          calls.push(stageInstanceId);
          return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
        },
        async resumeAttempt() {
          return { status: "failed", reason: "not resumed" };
        },
      };
      const outcome = await runEngine({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipeline,
        pipelineId: "clone-chain-parallel",
        revision: null,
        store: second.runEvents,
        executor,
        clock: fixedClock("2026-01-01T00:10:00.000Z"),
        maxActiveStages: 4,
        signal: new AbortController().signal,
      });
      expect(outcome).toEqual({ status: "succeeded" });
      expect([...calls].sort()).toEqual([...instances, "gather"].sort());
      const events = await second.runEvents.read(LOCAL_OWNER, "run-1");
      expect(events.filter(({ event }) => event.type === "InstancesMinted")).toHaveLength(1);
      expect(foldRunState(events).instances.get("gather")?.state).toBe("succeeded");
      await second.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
