import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCompletedOnlyStageHandle,
  type StagePort,
  type StageRunInput,
} from "../src/agent/port.js";
import { RunManager } from "../src/runtime/runManager.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunStore } from "../src/runstore/port.js";
import { bootstrapStageflowHost } from "../src/server/bootstrap.js";
import type { StageEnvelope, TerminalEnvelope } from "../src/types/envelope.js";
import { okEnvelope, failEnvelope } from "./helpers/envelopes.js";
import { pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { waitFor } from "./helpers/waitFor.js";
import { seedDiamondRun } from "./helpers/seedDiamondRun.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

function schedulerStageId(input: StageRunInput): string {
  return input.stageId ?? input.stage.id;
}

function gatedFanInAgent(options: {
  behaviorsByStage: Record<
    string,
    Array<
      | { type: "emit"; envelope: StageEnvelope }
      | { type: "fail"; reason: string; envelope?: StageEnvelope }
      | { type: "throw"; message: string }
    >
  >;
}): StagePort & {
  openCounts: Map<string, number>;
  priorByStage: Map<
    string,
    Array<Record<string, TerminalEnvelope | TerminalEnvelope[]> | undefined>
  >;
} {
  const openCounts = new Map<string, number>();
  const stageIndex = new Map<string, number>();
  const priorByStage = new Map<
    string,
    Array<Record<string, TerminalEnvelope | TerminalEnvelope[]> | undefined>
  >();

  const agent: StagePort & {
    openCounts: Map<string, number>;
    priorByStage: Map<
      string,
      Array<Record<string, TerminalEnvelope | TerminalEnvelope[]> | undefined>
    >;
  } = {
    openCounts,
    priorByStage,
    openStage(input: StageRunInput) {
      const stageId = schedulerStageId(input);
      openCounts.set(stageId, (openCounts.get(stageId) ?? 0) + 1);
      const priors = priorByStage.get(stageId) ?? [];
      priors.push(input.priorEnvelopesByStage);
      priorByStage.set(stageId, priors);
      const index = stageIndex.get(stageId) ?? 0;
      stageIndex.set(stageId, index + 1);
      const behaviors = options.behaviorsByStage[stageId] ?? [];
      const behavior = behaviors[index] ?? {
        type: "emit" as const,
        envelope: okEnvelope(`${stageId}-fallback`),
      };
      if (behavior.type === "fail") {
        return createCompletedOnlyStageHandle({
          stageId,
          run: async () => ({
            ok: false as const,
            reason: behavior.reason,
            ...(behavior.envelope !== undefined
              ? { envelope: behavior.envelope }
              : {}),
          }),
        });
      }
      if (behavior.type === "throw") {
        return createCompletedOnlyStageHandle({
          stageId,
          run: async () => {
            throw new Error(behavior.message);
          },
        });
      }
      return createCompletedOnlyStageHandle({
        stageId,
        run: async () => ({
          ok: true as const,
          envelope: behavior.envelope,
        }),
      });
    },
    async runStage(input) {
      const handle = agent.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") {
        return { ok: false, reason: "unexpected wait" };
      }
      return event.result;
    },
  };
  return agent;
}

async function seedAcceptedFailurePendingJoin(
  store: RunStore,
  persistedStatus: "running" | "failed" = "running",
): Promise<{ runId: string }> {
  const { runId } = await seedDiamondRun(
    store,
    "diamond-fan-in-accepted",
    {
      clarify: "succeeded",
      research: "failed",
      validation: "succeeded",
      synthesize: "pending",
    },
    persistedStatus,
  );
  await store.writeEnvelope(
    LOCAL_OWNER,
    runId,
    "clarify",
    okEnvelope("clarify-ok", { fork_choice: ["research", "validation"] }),
  );
  await store.writeEnvelope(LOCAL_OWNER, runId, "research", {
    status: "failure",
    summary: "research boom",
    artifacts: [],
  });
  await store.writeEnvelope(LOCAL_OWNER, runId, "validation", okEnvelope("validation-ok"));
  return { runId };
}

describe("generic fan-in retry invalidation", () => {
  it.each([
    { retried: "research", kept: "validation" },
    { retried: "validation", kept: "research" },
  ] as const)(
    "retry $retried reruns synthesize with new $retried + preserved $kept",
    async ({ retried, kept }) => {
      const root = await mkdtemp(path.join(tmpdir(), `sf-diamond-retry-${retried}-`));
      const store = createRunStore({ rootDir: root });
      const agent = gatedFanInAgent({
        behaviorsByStage: {
          clarify: [{ type: "emit", envelope: okEnvelope("clarify-ok") }],
          [retried]: [
            { type: "emit", envelope: okEnvelope(`${retried}-first`) },
            { type: "emit", envelope: okEnvelope(`${retried}-retry`) },
          ],
          [kept]: [{ type: "emit", envelope: okEnvelope(`${kept}-kept`) }],
          synthesize: [
            { type: "emit", envelope: okEnvelope("syn-first") },
            { type: "emit", envelope: okEnvelope("syn-retry") },
          ],
        },
      });
      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent,
        store,
        cwd: fixtures,
        maxActiveStagesPerRun: 4,
      });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        task: SAMPLE_TASK,
        pipeline: pipelinePath("diamond-fan-in"),
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, started.runId)).status === "succeeded");

      const retry = await manager.retryStage(started.runId, retried);
      expect(retry.ok).toBe(true);

      await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, started.runId)).status === "succeeded");

      expect(agent.openCounts.get(retried)).toBe(2);
      expect(agent.openCounts.get(kept)).toBe(1);
      expect(agent.openCounts.get("synthesize")).toBe(2);
      expect(agent.openCounts.get("clarify")).toBe(1);

      const synPriors = agent.priorByStage.get("synthesize") ?? [];
      expect(synPriors).toHaveLength(2);
      const retryPrior = synPriors[1];
      expect(Object.keys(retryPrior ?? {})).toEqual(["research", "validation"]);
      expect(retryPrior?.[retried]).toEqual(okEnvelope(`${retried}-retry`));
      expect(retryPrior?.[kept]).toEqual(okEnvelope(`${kept}-kept`));
      expect(retryPrior?.[`${retried}~1`]).toBeUndefined();

      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      const attempts = (id: string) =>
        detail.stages.find((s) => s.stage_id === id)?.attempt_count;
      expect(attempts(kept)).toBe(1);
      expect(attempts(retried)).toBe(2);
      expect(attempts("synthesize")).toBe(2);
    },
    15000,
  );

  it("accepted-fork diamond: retry research does not remint the sibling fork branch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-diamond-retry-fork-"));
    const store = createRunStore({ rootDir: root });
    const forkChoice = ["research", "validation"] as const;
    const agent = gatedFanInAgent({
      behaviorsByStage: {
        clarify: [
          {
            type: "emit",
            envelope: okEnvelope("clarify-ok", {
              fork_choice: [...forkChoice],
            }),
          },
        ],
        research: [
          { type: "emit", envelope: okEnvelope("research-first") },
          { type: "emit", envelope: okEnvelope("research-retry") },
        ],
        validation: [{ type: "emit", envelope: okEnvelope("validation-kept") }],
        synthesize: [
          { type: "emit", envelope: okEnvelope("syn-first") },
          { type: "emit", envelope: okEnvelope("syn-retry") },
        ],
      },
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: fixtures,
      maxActiveStagesPerRun: 4,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("diamond-fan-in-accepted"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, started.runId)).status === "succeeded");

    const before = await store.readRun(LOCAL_OWNER, started.runId);
    const clarifyBefore = before.stages.find((s) => s.stage_id === "clarify");
    expect(clarifyBefore?.envelope?.fork_choice).toEqual([...forkChoice]);

    const retry = await manager.retryStage(started.runId, "research");
    expect(retry.ok).toBe(true);

    await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, started.runId)).status === "succeeded");

    expect(agent.openCounts.get("clarify")).toBe(1);
    expect(agent.openCounts.get("validation")).toBe(1);
    expect(agent.openCounts.get("research")).toBe(2);
    expect(agent.openCounts.get("synthesize")).toBe(2);

    const after = await store.readRun(LOCAL_OWNER, started.runId);
    const clarifyAfter = after.stages.find((s) => s.stage_id === "clarify");
    expect(clarifyAfter?.envelope?.fork_choice).toEqual([...forkChoice]);
    expect(clarifyAfter?.attempt_count).toBe(1);
    expect(after.stages.find((s) => s.stage_id === "validation")?.attempt_count).toBe(1);
  }, 15000);

  it("retry of an accepted-failed parent that fails again does not run the join", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-diamond-retry-refail-"));
    const store = createRunStore({ rootDir: root });
    const agent = gatedFanInAgent({
      behaviorsByStage: {
        clarify: [
          {
            type: "emit",
            envelope: okEnvelope("clarify-ok", {
              fork_choice: ["research", "validation"],
            }),
          },
        ],
        research: [
          { type: "fail", reason: "research boom", envelope: failEnvelope("research-first-fail") },
          { type: "fail", reason: "research boom again", envelope: failEnvelope("research-retry-fail") },
        ],
        validation: [{ type: "emit", envelope: okEnvelope("validation-kept") }],
        synthesize: [{ type: "throw", message: "synthesize must not run" }],
      },
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: fixtures,
      maxActiveStagesPerRun: 4,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("diamond-fan-in-accepted"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return (
        detail.stages.find((s) => s.stage_id === "research")?.status === "failed" &&
        detail.stages.find((s) => s.stage_id === "validation")?.status === "succeeded" &&
        detail.stages.find((s) => s.stage_id === "synthesize")?.status === "pending"
      );
    });
    expect(agent.openCounts.get("synthesize") ?? 0).toBe(0);

    const retry = await manager.retryStage(started.runId, "research");
    expect(retry.ok).toBe(true);

    await waitFor(() => (agent.openCounts.get("research") ?? 0) === 2);

    expect(agent.openCounts.get("validation")).toBe(1);
    expect(agent.openCounts.get("synthesize") ?? 0).toBe(0);
    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(detail.stages.find((s) => s.stage_id === "research")?.status).toBe("failed");
    expect(detail.stages.find((s) => s.stage_id === "synthesize")?.status).toBe("pending");
  }, 15000);

  it("retries an accepted-failed parent while the join is still pending, then runs after success", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-diamond-retry-pending-join-"));
    const store = createRunStore({ rootDir: root });
    const agent = gatedFanInAgent({
      behaviorsByStage: {
        clarify: [
          {
            type: "emit",
            envelope: okEnvelope("clarify-ok", {
              fork_choice: ["research", "validation"],
            }),
          },
        ],
        research: [
          { type: "fail", reason: "research boom", envelope: failEnvelope("research-fail") },
          { type: "emit", envelope: okEnvelope("research-retry") },
        ],
        validation: [{ type: "emit", envelope: okEnvelope("validation-ok") }],
        synthesize: [{ type: "emit", envelope: okEnvelope("syn-ok") }],
      },
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: fixtures,
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("diamond-fan-in-accepted"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return (
        detail.stages.find((s) => s.stage_id === "research")?.status === "failed" &&
        detail.stages.find((s) => s.stage_id === "validation")?.status === "succeeded" &&
        detail.stages.find((s) => s.stage_id === "synthesize")?.status === "pending"
      );
    });
    expect(agent.openCounts.get("synthesize") ?? 0).toBe(0);

    const retry = await manager.retryStage(started.runId, "research");
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;

    await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, started.runId)).status === "succeeded");
    expect(agent.openCounts.get("research")).toBe(2);
    expect(agent.openCounts.get("synthesize")).toBe(1);
    const retryPrior = (agent.priorByStage.get("synthesize") ?? [])[0];
    expect(retryPrior?.research).toEqual(okEnvelope("research-retry"));
    expect(retryPrior?.validation).toEqual(okEnvelope("validation-ok"));
  }, 15000);

  it("retries when projected status is running but persisted meta is failed, then runs the join", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-diamond-retry-meta-"));
    const store = createRunStore({ rootDir: root });
    const { runId } = await seedAcceptedFailurePendingJoin(store, "failed");

    const detail = await store.readRun(LOCAL_OWNER, runId);
    const meta = await store.readRunMeta(LOCAL_OWNER, runId);
    expect(detail.status).toBe("running");
    expect(meta.status).toBe("failed");

    const agent = gatedFanInAgent({
      behaviorsByStage: {
        research: [{ type: "emit", envelope: okEnvelope("research-retry") }],
        synthesize: [{ type: "emit", envelope: okEnvelope("syn-ok") }],
      },
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: fixtures,
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });
    const result = await manager.retryStage(runId, "research");
    expect(result.ok).toBe(true);

    await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, runId)).status === "succeeded");
    expect(agent.openCounts.get("research")).toBe(1);
    expect(agent.openCounts.get("synthesize")).toBe(1);
    expect(agent.openCounts.get("validation")).toBeUndefined();
  }, 15000);

  it("host restart does not run a pending join behind an accepted failure", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-diamond-restart-join-"));
    const store = createRunStore({ rootDir: root });
    const { runId } = await seedAcceptedFailurePendingJoin(store);

    const agent = gatedFanInAgent({
      behaviorsByStage: {
        synthesize: [{ type: "throw", message: "synthesize must not run" }],
      },
    });
    const boot = await bootstrapStageflowHost({
      agent,
      cwd: fixtures,
      rootDir: root,
      store,
    });

    expect(agent.openCounts.get("synthesize") ?? 0).toBe(0);
    expect(agent.openCounts.get("research")).toBeUndefined();
    const detail = await store.readRun(LOCAL_OWNER, runId);
    expect(detail.stages.find((s) => s.stage_id === "research")?.status).toBe(
      "failed",
    );
    expect(detail.stages.find((s) => s.stage_id === "synthesize")?.status).toBe(
      "pending",
    );
    expect(boot.manager.getActiveRunIds()).not.toContain(runId);
  }, 15000);
});
