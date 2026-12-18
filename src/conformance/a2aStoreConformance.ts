import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { A2aArtifactRow, A2aCreateTask, A2aStorePort } from "../a2a/storePort.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../owner/ownerScope.js";

export type A2aStoreFixture = {
  store: A2aStorePort;
  dispose?: () => Promise<void> | void;
};

const OTHER = ownerScope("other");
const CALLER = "caller-a";

const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();

function task(taskId: string, extra: Partial<A2aCreateTask> = {}): A2aCreateTask {
  return {
    taskId,
    contextId: "ctx-1",
    callerId: CALLER,
    publicationId: "pub",
    publicationRevision: "rev-1",
    submissionKey: `sub-${taskId}`,
    runId: `run-${taskId}`,
    now: at(1),
    ...extra,
  };
}

function artifact(artifactId: string, extra: Partial<A2aArtifactRow> = {}): Omit<A2aArtifactRow, "task_id"> {
  return {
    artifact_id: artifactId,
    name: `${artifactId}.md`,
    media_type: "text/markdown",
    size: 5,
    blob_key: `a2a-artifacts/t/${artifactId}`,
    content_path: null,
    hash: "h",
    created_at: at(2),
    ...extra,
  };
}

async function seed(store: A2aStorePort, owner: OwnerScope, taskId: string, extra: Partial<A2aCreateTask> = {}): Promise<void> {
  await store.createTask(owner, task(taskId, extra));
}

/**
 * Behaviour every `A2aStorePort` keeps: the task lifecycle and its terminal states (a task finishes
 * exactly once), context threading, message tombstones, artifact rows with a blob key, run deletion,
 * retention, and owner isolation.
 */
export function defineA2aStoreConformance(name: string, create: () => A2aStoreFixture | Promise<A2aStoreFixture>): void {
  describe(`a2a store (${name})`, () => {
    let fixture: A2aStoreFixture;
    let store: A2aStorePort;

    beforeEach(async () => {
      fixture = await create();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    describe("task lifecycle", () => {
      it("creates a submitted task and finds it by id and submission key", async () => {
        const created = await store.createTask(LOCAL_OWNER, task("t1", {
          kind: "standalone",
          resultStageId: "check",
          pinned: { resultStage: "check", includePayload: true, artifacts: ["a.md"], callerAnswerableStages: [] },
        }));
        expect(created).toEqual({
          task_id: "t1",
          context_id: "ctx-1",
          caller_id: CALLER,
          publication_id: "pub",
          publication_revision: "rev-1",
          submission_key: "sub-t1",
          run_id: "run-t1",
          state: "submitted",
          result_json: null,
          kind: "standalone",
          result_stage_id: "check",
          pinned_json: JSON.stringify({ resultStage: "check", includePayload: true, artifacts: ["a.md"], callerAnswerableStages: [] }),
          created_at: at(1),
          updated_at: at(1),
        });
        expect(await store.getTask(LOCAL_OWNER, "t1")).toEqual(created);
        expect(await store.getTaskBySubmissionKey(LOCAL_OWNER, "sub-t1")).toEqual(created);
        expect(await store.getTask(LOCAL_OWNER, "missing")).toBeUndefined();
        expect(await store.getTaskBySubmissionKey(LOCAL_OWNER, "missing")).toBeUndefined();
      });

      it("defaults a task to invoke with no result stage and no pin", async () => {
        const created = await store.createTask(LOCAL_OWNER, task("t1"));
        expect(created).toMatchObject({ kind: "invoke", result_stage_id: null, pinned_json: null });
      });

      it("refuses a second task with the same submission key", async () => {
        await seed(store, LOCAL_OWNER, "t1", { submissionKey: "same" });
        await expect(store.createTask(LOCAL_OWNER, task("t2", { submissionKey: "same" }))).rejects.toThrow();
      });

      it.each(["completed", "failed", "canceled"] as const)("finishes a task as %s exactly once", async (state) => {
        await seed(store, LOCAL_OWNER, "t1");
        const resultJson = state === "completed" ? JSON.stringify({ summary: "done" }) : null;
        const first = await store.finishTask(LOCAL_OWNER, "t1", { state, resultJson, artifacts: [], now: at(3) });
        expect(first).toBe(true);
        expect(await store.getTask(LOCAL_OWNER, "t1")).toMatchObject({ state, result_json: resultJson, updated_at: at(3) });

        const second = await store.finishTask(LOCAL_OWNER, "t1", {
          state: "completed",
          resultJson: JSON.stringify({ summary: "again" }),
          artifacts: [artifact("late")],
          now: at(4),
        });
        expect(second).toBe(false);
        expect(await store.getTask(LOCAL_OWNER, "t1")).toMatchObject({ state, result_json: resultJson, updated_at: at(3) });
        expect(await store.listArtifacts(LOCAL_OWNER, "t1")).toEqual([]);
      });

      it("finishes a missing task as a no-op", async () => {
        expect(await store.finishTask(LOCAL_OWNER, "missing", { state: "failed", resultJson: null, artifacts: [], now: at(2) })).toBe(false);
      });

      it("lets only one of two concurrent finishes win", async () => {
        await seed(store, LOCAL_OWNER, "t1");
        const results = await Promise.all([
          store.finishTask(LOCAL_OWNER, "t1", { state: "completed", resultJson: "{}", artifacts: [artifact("a1")], now: at(2) }),
          store.finishTask(LOCAL_OWNER, "t1", { state: "failed", resultJson: null, artifacts: [artifact("a2")], now: at(2) }),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await store.listArtifacts(LOCAL_OWNER, "t1")).toHaveLength(results[0] ? 1 : 0);
      });

      it("counts only a caller's tasks that are not terminal", async () => {
        await seed(store, LOCAL_OWNER, "t1");
        await seed(store, LOCAL_OWNER, "t2");
        await seed(store, LOCAL_OWNER, "t3", { callerId: "caller-b" });
        expect(await store.hasTasksForCaller(LOCAL_OWNER, CALLER)).toBe(true);
        expect(await store.hasTasksForCaller(LOCAL_OWNER, "caller-z")).toBe(false);
        expect(await store.countNonterminal(LOCAL_OWNER, CALLER)).toBe(2);
        await store.finishTask(LOCAL_OWNER, "t1", { state: "canceled", resultJson: null, artifacts: [], now: at(2) });
        expect(await store.countNonterminal(LOCAL_OWNER, CALLER)).toBe(1);
        expect(await store.hasTasksForCaller(LOCAL_OWNER, CALLER)).toBe(true);
      });
    });

    describe("contexts", () => {
      it("generates a context id when none is given", async () => {
        const a = await store.ensureContext(LOCAL_OWNER, CALLER, undefined, at(1));
        const b = await store.ensureContext(LOCAL_OWNER, CALLER, undefined, at(1));
        expect(a).toEqual(expect.any(String));
        expect(a).not.toBe(b);
        expect(await store.ensureContext(LOCAL_OWNER, CALLER, a, at(2))).toBe(a);
      });

      it("creates a named context once and threads the caller's tasks through it", async () => {
        expect(await store.ensureContext(LOCAL_OWNER, CALLER, "ctx-x", at(1))).toBe("ctx-x");
        expect(await store.ensureContext(LOCAL_OWNER, CALLER, "ctx-x", at(2))).toBe("ctx-x");
        await seed(store, LOCAL_OWNER, "t1", { contextId: "ctx-x", now: at(1) });
        await seed(store, LOCAL_OWNER, "t2", { contextId: "ctx-y", now: at(2) });
        await seed(store, LOCAL_OWNER, "t3", { contextId: "ctx-x", now: at(3) });
        expect((await store.listTasksForCaller(LOCAL_OWNER, CALLER, "ctx-x")).map((t) => t.task_id)).toEqual(["t1", "t3"]);
        expect((await store.listTasksForCaller(LOCAL_OWNER, CALLER, undefined)).map((t) => t.task_id)).toEqual(["t1", "t2", "t3"]);
      });

      it("refuses a context that belongs to another caller", async () => {
        await store.ensureContext(LOCAL_OWNER, CALLER, "ctx-x", at(1));
        await expect(store.ensureContext(LOCAL_OWNER, "caller-b", "ctx-x", at(2))).rejects.toThrow(/different caller/);
      });

      it("lists a caller's tasks oldest first, creation order breaking ties", async () => {
        await seed(store, LOCAL_OWNER, "t-b", { now: at(2) });
        await seed(store, LOCAL_OWNER, "t-c", { now: at(1) });
        await seed(store, LOCAL_OWNER, "t-a", { now: at(2) });
        await seed(store, LOCAL_OWNER, "t-x", { callerId: "caller-b", now: at(1) });
        expect((await store.listTasksForCaller(LOCAL_OWNER, CALLER, undefined)).map((t) => t.task_id)).toEqual(["t-c", "t-b", "t-a"]);
      });
    });

    describe("messages", () => {
      it("records a message once per caller and message id and replays its outcome", async () => {
        await store.recordMessage(LOCAL_OWNER, {
          callerId: CALLER,
          messageId: "m1",
          taskId: "t1",
          operation: "invoke",
          requestHash: "hash-1",
          outcome: { ok: true },
          now: at(1),
        });
        expect(await store.getMessage(LOCAL_OWNER, CALLER, "m1")).toEqual({ taskId: "t1", requestHash: "hash-1", outcome: { ok: true } });
        expect(await store.getMessage(LOCAL_OWNER, "caller-b", "m1")).toBeUndefined();
        await expect(
          store.recordMessage(LOCAL_OWNER, {
            callerId: CALLER,
            messageId: "m1",
            taskId: "t2",
            operation: "invoke",
            requestHash: "hash-2",
            outcome: { ok: true },
            now: at(2),
          }),
        ).rejects.toThrow();
        expect(await store.getMessage(LOCAL_OWNER, CALLER, "m1")).toMatchObject({ taskId: "t1", requestHash: "hash-1" });
      });

      it("keeps each message's own task in the order they were sent", async () => {
        for (const [index, id] of ["m1", "m2", "m3"].entries()) {
          await store.recordMessage(LOCAL_OWNER, {
            callerId: CALLER,
            messageId: id,
            taskId: `t${index}`,
            operation: index === 0 ? "invoke" : "answer",
            requestHash: `h${index}`,
            outcome: { ok: true, step: index },
            now: at(index + 1),
          });
        }
        const replays = await Promise.all(["m1", "m2", "m3"].map((id) => store.getMessage(LOCAL_OWNER, CALLER, id)));
        expect(replays.map((m) => m?.outcome)).toEqual([{ ok: true, step: 0 }, { ok: true, step: 1 }, { ok: true, step: 2 }]);
      });
    });

    describe("artifacts", () => {
      it("stores artifact rows with their blob key when a task completes", async () => {
        await seed(store, LOCAL_OWNER, "t1");
        await store.finishTask(LOCAL_OWNER, "t1", {
          state: "completed",
          resultJson: JSON.stringify({ summary: "done" }),
          artifacts: [artifact("a1"), artifact("a2", { media_type: null, size: 9 })],
          now: at(2),
        });
        const rows = await store.listArtifacts(LOCAL_OWNER, "t1");
        expect(rows).toEqual([
          { ...artifact("a1"), task_id: "t1" },
          { ...artifact("a2", { media_type: null, size: 9 }), task_id: "t1" },
        ]);
        expect(await store.getArtifact(LOCAL_OWNER, "t1", "a2")).toEqual({ ...artifact("a2", { media_type: null, size: 9 }), task_id: "t1" });
        expect(await store.getArtifact(LOCAL_OWNER, "t2", "a2")).toBeUndefined();
        expect(await store.getArtifact(LOCAL_OWNER, "t1", "missing")).toBeUndefined();
      });
    });

    describe("deletion and retention", () => {
      it("deletes a run's tasks with their messages and artifact rows, returning the content to remove", async () => {
        await seed(store, LOCAL_OWNER, "t1", { runId: "run-1" });
        await seed(store, LOCAL_OWNER, "t2", { runId: "run-2" });
        await store.finishTask(LOCAL_OWNER, "t1", { state: "completed", resultJson: "{}", artifacts: [artifact("a1")], now: at(2) });
        await store.recordMessage(LOCAL_OWNER, { callerId: CALLER, messageId: "m1", taskId: "t1", operation: "invoke", requestHash: "h", outcome: {}, now: at(1) });
        await store.recordMessage(LOCAL_OWNER, { callerId: CALLER, messageId: "m2", taskId: "t2", operation: "invoke", requestHash: "h", outcome: {}, now: at(1) });

        const removed = await store.deleteTasksForRun(LOCAL_OWNER, "run-1");
        expect(removed).toEqual([{ owner: LOCAL_OWNER, taskId: "t1", artifacts: [{ ...artifact("a1"), task_id: "t1" }] }]);
        expect(await store.getTask(LOCAL_OWNER, "t1")).toBeUndefined();
        expect(await store.listArtifacts(LOCAL_OWNER, "t1")).toEqual([]);
        expect(await store.getMessage(LOCAL_OWNER, CALLER, "m1")).toBeUndefined();
        expect(await store.getTask(LOCAL_OWNER, "t2")).toBeDefined();
        expect(await store.getMessage(LOCAL_OWNER, CALLER, "m2")).toBeDefined();
        expect(await store.deleteTasksForRun(LOCAL_OWNER, "run-1")).toEqual([]);
      });

      it("prunes terminal tasks past the cutoff and old message tombstones, for every owner", async () => {
        await seed(store, LOCAL_OWNER, "old-done");
        await seed(store, LOCAL_OWNER, "old-running");
        await seed(store, LOCAL_OWNER, "new-done");
        await seed(store, OTHER, "other-done");
        await store.finishTask(LOCAL_OWNER, "old-done", { state: "completed", resultJson: "{}", artifacts: [artifact("a1")], now: at(2) });
        await store.finishTask(LOCAL_OWNER, "new-done", { state: "failed", resultJson: null, artifacts: [], now: at(20) });
        await store.finishTask(OTHER, "other-done", { state: "canceled", resultJson: null, artifacts: [], now: at(3) });
        await store.recordMessage(LOCAL_OWNER, { callerId: CALLER, messageId: "old", taskId: "gone", operation: "invoke", requestHash: "h", outcome: {}, now: at(1) });
        await store.recordMessage(LOCAL_OWNER, { callerId: CALLER, messageId: "new", taskId: "gone", operation: "invoke", requestHash: "h", outcome: {}, now: at(20) });

        const { removedTasks, removedMessages } = await store.pruneExpired(at(10), at(10));
        expect(
          removedTasks
            .map((t) => ({ owner: t.owner.id, taskId: t.taskId, artifacts: t.artifacts.map((a) => a.artifact_id) }))
            .sort((a, b) => (a.taskId < b.taskId ? -1 : 1)),
        ).toEqual([
          { owner: "local", taskId: "old-done", artifacts: ["a1"] },
          { owner: "other", taskId: "other-done", artifacts: [] },
        ]);
        expect(removedMessages).toBe(1);
        expect(await store.getTask(LOCAL_OWNER, "old-running")).toBeDefined();
        expect(await store.getTask(LOCAL_OWNER, "new-done")).toBeDefined();
        expect(await store.getMessage(LOCAL_OWNER, CALLER, "new")).toBeDefined();
      });
    });

    describe("owner isolation", () => {
      it("hides one owner's tasks, contexts, messages and artifacts from another", async () => {
        await store.ensureContext(LOCAL_OWNER, CALLER, "ctx-1", at(1));
        await seed(store, LOCAL_OWNER, "t1", { submissionKey: "same" });
        await store.finishTask(LOCAL_OWNER, "t1", { state: "completed", resultJson: "{}", artifacts: [artifact("a1")], now: at(2) });
        await store.recordMessage(LOCAL_OWNER, { callerId: CALLER, messageId: "m1", taskId: "t1", operation: "invoke", requestHash: "h", outcome: {}, now: at(1) });

        expect(await store.getTask(OTHER, "t1")).toBeUndefined();
        expect(await store.getTaskBySubmissionKey(OTHER, "same")).toBeUndefined();
        expect(await store.listTasksForCaller(OTHER, CALLER, undefined)).toEqual([]);
        expect(await store.hasTasksForCaller(OTHER, CALLER)).toBe(false);
        expect(await store.countNonterminal(OTHER, CALLER)).toBe(0);
        expect(await store.listArtifacts(OTHER, "t1")).toEqual([]);
        expect(await store.getArtifact(OTHER, "t1", "a1")).toBeUndefined();
        expect(await store.getMessage(OTHER, CALLER, "m1")).toBeUndefined();
        expect(await store.deleteTasksForRun(OTHER, "run-t1")).toEqual([]);
        expect(await store.finishTask(OTHER, "t1", { state: "failed", resultJson: null, artifacts: [], now: at(3) })).toBe(false);
        expect(await store.getTask(LOCAL_OWNER, "t1")).toMatchObject({ state: "completed" });
      });

      it("lets two owners use the same context id, submission key and message id", async () => {
        await store.ensureContext(LOCAL_OWNER, CALLER, "ctx-1", at(1));
        expect(await store.ensureContext(OTHER, "caller-b", "ctx-1", at(1))).toBe("ctx-1");
        await seed(store, LOCAL_OWNER, "t1", { submissionKey: "same" });
        await seed(store, OTHER, "t2", { submissionKey: "same" });
        expect((await store.getTaskBySubmissionKey(OTHER, "same"))?.task_id).toBe("t2");
        for (const owner of [LOCAL_OWNER, OTHER]) {
          await store.recordMessage(owner, { callerId: CALLER, messageId: "m1", taskId: owner.id, operation: "invoke", requestHash: "h", outcome: {}, now: at(1) });
        }
        expect((await store.getMessage(OTHER, CALLER, "m1"))?.taskId).toBe("other");
        expect((await store.getMessage(LOCAL_OWNER, CALLER, "m1"))?.taskId).toBe("local");
      });
    });
  });
}
