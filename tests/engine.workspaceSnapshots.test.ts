import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { parseBlobKey } from "../src/blobs/blobKey.js";
import { runEngine, type StageExecutorPort, type WorkspaceSnapshotsPort } from "../src/engine/engineLoop.js";
import { decideRecovery } from "../src/engine/operatorActions.js";
import { answerGate } from "../src/engine/gates.js";
import type { RunEventStore } from "../src/engine/eventStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryWorkspaceSnapshots } from "../src/toolExecutor/memoryWorkspaceSnapshots.js";
import type { ToolWorkspace } from "../src/toolExecutor/types.js";
import { bindWorkspaceSnapshots } from "../src/toolExecutor/workspaceSnapshots.js";
import { fixedClock, loadEnginePipeline, newRunStore, okEnvelope } from "./helpers/engineHarness.js";

const scratches: string[] = [];
afterEach(async () => {
  await Promise.all(scratches.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function rig(options: { fixture?: string; executor?: (holder: { current: ToolWorkspace }, calls: string[]) => StageExecutorPort } = {}) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "sf-engine-snap-"));
  scratches.push(scratch);
  const first = path.join(scratch, "first");
  await mkdir(first);
  const holder: { current: ToolWorkspace } = { current: { owner: LOCAL_OWNER, id: "ws", root: first } };
  const blobs = new MemoryBlobStore();
  const bound = bindWorkspaceSnapshots(new MemoryWorkspaceSnapshots(blobs, { restoreParent: scratch }), holder);
  const calls: string[] = [];
  const failRestores = { count: 0 };
  const failSnapshots = { count: 0 };
  const failDiscards = { count: 0 };
  const port: WorkspaceSnapshotsPort = {
    snapshot: async (owner, input) => {
      calls.push("snapshot");
      if (failSnapshots.count > 0) {
        failSnapshots.count -= 1;
        throw new Error("snapshot io");
      }
      return bound.snapshot(owner, input);
    },
    restore: async (owner, input) => {
      calls.push("restore");
      if (failRestores.count > 0) {
        failRestores.count -= 1;
        throw new Error("disk full");
      }
      return bound.restore(owner, input);
    },
    discard: async (owner, input) => {
      calls.push("discard");
      if (failDiscards.count > 0) {
        failDiscards.count -= 1;
        throw new Error("discard io");
      }
      return bound.discard(owner, input);
    },
  };
  const resumedWith: string[] = [];
  const executor: StageExecutorPort = options.executor?.(holder, calls) ?? {
    async runAttempt() {
      await writeFile(path.join(holder.current.root, "state.txt"), "kept");
      return { status: "waiting", gates: [{ gateId: "g", kind: "free_text", prompt: { q: 1 } }] };
    },
    async resumeAttempt() {
      calls.push("resume");
      resumedWith.push(await readFile(path.join(holder.current.root, "state.txt"), "utf8"));
      return { status: "succeeded", envelope: okEnvelope("done") };
    },
  };
  const { store, runId } = newRunStore();
  const pipeline = await loadEnginePipeline(options.fixture ?? "hitl-four-kinds-proving");
  const drive = (signal = new AbortController().signal, snapshots: WorkspaceSnapshotsPort | null = port) =>
    runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store: store as RunEventStore,
      executor,
      clock: fixedClock(),
      maxActiveStages: 2,
      signal,
      ...(snapshots !== null ? { snapshots } : {}),
    });
  const types = async () => (await store.read(LOCAL_OWNER, runId)).map((e) => e.event.type);
  const answer = () =>
    answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "g", answer: "yes", at: "2026-01-01T00:10:00.000Z" });
  const leftover = async () =>
    (await blobs.list(LOCAL_OWNER, parseBlobKey(`snapshots/${runId}`))).keys.length;
  return { holder, calls, failRestores, failSnapshots, failDiscards, resumedWith, drive, types, answer, leftover, store, runId, executor };
}

describe("runEngine workspace snapshots", () => {
  it("snapshots when the run starts waiting and does not repeat while it keeps waiting", async () => {
    const t = await rig();
    expect(await t.drive()).toEqual({ status: "waiting" });
    expect(t.calls).toEqual(["snapshot"]);
    const events = await t.store.read(LOCAL_OWNER, t.runId);
    const snapshotted = events.filter((e) => e.event.type === "WorkspaceSnapshotted");
    expect(snapshotted).toHaveLength(1);
    expect(events[events.length - 1]!.event.type).toBe("WorkspaceSnapshotted");

    expect(await t.drive()).toEqual({ status: "waiting" });
    expect(t.calls).toEqual(["snapshot"]);
    expect(await t.leftover()).toBeGreaterThan(0);
  });

  it("restores before the first resume, appends WorkspaceRestored and discards on finish", async () => {
    const t = await rig();
    await t.drive();
    const released = t.holder.current.root;
    await rm(released, { recursive: true, force: true });
    await t.answer();

    expect(await t.drive()).toEqual({ status: "succeeded" });
    expect(t.calls).toEqual(["snapshot", "restore", "resume", "discard"]);
    expect(t.resumedWith).toEqual(["kept"]);
    expect(t.holder.current.root).not.toBe(released);
    const types = await t.types();
    expect(types.filter((x) => x === "WorkspaceSnapshotted")).toHaveLength(1);
    expect(types.indexOf("WorkspaceRestored")).toBeGreaterThan(types.indexOf("GateAnswered"));
    expect(types.indexOf("WorkspaceRestored")).toBeLessThan(types.indexOf("AttemptSucceeded"));
    expect(types[types.length - 1]).toBe("RunFinished");
    expect(await t.leftover()).toBe(0);
  });

  it("repeats a failed restore without writing WorkspaceRestored", async () => {
    const t = await rig();
    await t.drive();
    await rm(t.holder.current.root, { recursive: true, force: true });
    await t.answer();

    t.failRestores.count = 1;
    await expect(t.drive()).rejects.toThrow("disk full");
    expect(await t.types()).not.toContain("WorkspaceRestored");
    expect(t.calls).not.toContain("resume");

    expect(await t.drive()).toEqual({ status: "succeeded" });
    expect(t.resumedWith).toEqual(["kept"]);
    expect(t.calls.filter((c) => c === "restore")).toHaveLength(2);
  });

  it("discards the snapshot when a waiting run is cancelled", async () => {
    const t = await rig();
    await t.drive();
    const cancel = new AbortController();
    cancel.abort();
    expect(await t.drive(cancel.signal)).toEqual({ status: "cancelled" });
    expect(t.calls).toEqual(["snapshot", "discard"]);
    expect(t.calls).not.toContain("restore");
    expect(await t.leftover()).toBe(0);
  });

  it("writes no workspace event and makes no call without a port", async () => {
    const t = await rig();
    expect(await t.drive(undefined, null)).toEqual({ status: "waiting" });
    await t.answer();
    expect(await t.drive(undefined, null)).toEqual({ status: "succeeded" });
    expect(t.calls).toEqual(["resume"]);
    const types = await t.types();
    expect(types).not.toContain("WorkspaceSnapshotted");
    expect(types).not.toContain("WorkspaceRestored");
  });
});

function verifyOnce(holder: { current: ToolWorkspace }, calls: string[]): StageExecutorPort {
  return {
    async runAttempt({ stageInstanceId, attempt }) {
      calls.push(`run:${stageInstanceId}#${attempt}`);
      if (stageInstanceId === "check" && attempt === 1) {
        await writeFile(path.join(holder.current.root, "state.txt"), "kept");
        return { status: "verify_failed", envelope: okEnvelope("nope"), reason: "Completion verification failed: marker" };
      }
      if (stageInstanceId === "check") {
        calls.push(`saw:${await readFile(path.join(holder.current.root, "state.txt"), "utf8")}`);
      }
      return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
    },
    async resumeAttempt() {
      return { status: "failed", reason: "not resumed" };
    },
  };
}

const AT = "2026-04-01T00:00:00.000Z";

describe("runEngine workspace snapshots: recovery and failures", () => {
  it("releases the workspace at recovery_pending and restores before the retried attempt", async () => {
    const t = await rig({ fixture: "verify-manual", executor: verifyOnce });
    expect(await t.drive()).toEqual({ status: "recovery_pending" });
    expect(t.calls).toEqual(["run:check#1", "snapshot"]);
    await rm(t.holder.current.root, { recursive: true, force: true });
    await decideRecovery({ store: t.store, owner: LOCAL_OWNER, runId: t.runId, stageInstanceId: "check", action: "retry", at: AT });

    expect(await t.drive()).toEqual({ status: "succeeded" });
    expect(t.calls).toEqual(["run:check#1", "snapshot", "restore", "run:check#2", "saw:kept", "run:next#1", "discard"]);
    const types = await t.types();
    expect(types.filter((x) => x === "WorkspaceSnapshotted")).toHaveLength(1);
    expect(types.indexOf("WorkspaceRestored")).toBeGreaterThan(types.indexOf("RecoveryDecided"));
  });

  it("discards the snapshot when a stopped recovery fails the run, and never restores", async () => {
    const t = await rig({ fixture: "verify-manual", executor: verifyOnce });
    await t.drive();
    await decideRecovery({ store: t.store, owner: LOCAL_OWNER, runId: t.runId, stageInstanceId: "check", action: "stop", at: AT });
    expect(await t.drive()).toEqual({ status: "failed" });
    expect(t.calls).toEqual(["run:check#1", "snapshot", "discard"]);
    expect(await t.leftover()).toBe(0);
  });

  it("writes no WorkspaceSnapshotted when snapshot fails, and tries again on the next call", async () => {
    const t = await rig();
    t.failSnapshots.count = 1;
    await expect(t.drive()).rejects.toThrow("snapshot io");
    expect(await t.types()).not.toContain("WorkspaceSnapshotted");
    expect(await t.drive()).toEqual({ status: "waiting" });
    expect(await t.types()).toContain("WorkspaceSnapshotted");
  });

  it("does not finish the run when discard fails, and finishes on the next call", async () => {
    const t = await rig();
    await t.drive();
    await t.answer();
    t.failDiscards.count = 1;
    await expect(t.drive()).rejects.toThrow("discard io");
    expect(await t.types()).not.toContain("RunFinished");
    expect(await t.drive()).toEqual({ status: "succeeded" });
    expect(await t.leftover()).toBe(0);
  });
});
