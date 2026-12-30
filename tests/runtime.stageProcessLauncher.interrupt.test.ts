import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { Effect, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";

const mockWorker = fileURLToPath(
  new URL("./fixtures/mockStageWorker.mjs", import.meta.url),
);

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("StageProcessLauncher child lifetime", () => {
  it("interrupting a launch terminates the worker and frees its slot", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "sf-launch-interrupt-"));
    const launcher = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "60000", MOCK_EXIT_CODE: "0" },
      maxActiveStageProcesses: 1,
    });
    const fiber = Effect.runFork(
      launcher.launchEffect({ owner: LOCAL_OWNER, runId: "run-int", stageId: "s", rootDir }),
    );
    await until(() => launcher.activeCount() === 1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await until(() => launcher.activeCount() === 0);
    expect(launcher.activeCount()).toBe(0);

    const next = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "10", MOCK_EXIT_CODE: "0" },
      maxActiveStageProcesses: 1,
    });
    expect(await next.launch({ owner: LOCAL_OWNER, runId: "run-next", stageId: "s", rootDir })).toEqual({
      type: "succeeded",
    });
  }, 20_000);

  it("a launch that finishes on its own leaves no child", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "sf-launch-done-"));
    const launcher = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "10", MOCK_EXIT_CODE: "0" },
    });
    expect(await launcher.launch({ owner: LOCAL_OWNER, runId: "run-ok", stageId: "s", rootDir })).toEqual({
      type: "succeeded",
    });
    expect(launcher.activeCount()).toBe(0);
  });

  it("cancelRun leaves no child", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "sf-launch-cancel-"));
    const launcher = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "60000", MOCK_EXIT_CODE: "0" },
    });
    const pending = launcher.launch({ owner: LOCAL_OWNER, runId: "run-c", stageId: "s", rootDir });
    await until(() => launcher.activeCount() === 1);
    await launcher.cancelRun("run-c", 1000);
    const result = await pending;
    expect(result.type).toBe("failed");
    expect(launcher.activeCount()).toBe(0);
  }, 20_000);

  it.each([0, 1, 2, 3, 4, 5])("cancelRun %i microtasks into a launch starts no worker that outlives it", async (ticks) => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "sf-launch-early-cancel-"));
    const launcher = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "1500", MOCK_EXIT_CODE: "0", CURSOR_API_KEY: "" },
      maxActiveStageProcesses: 1,
    });
    const pending = launcher.launch({ owner: LOCAL_OWNER, runId: "run-early", stageId: "s", rootDir, model: "cursor/auto" });
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await launcher.cancelRun("run-early", 1000);
    expect((await pending).type).toBe("failed");
    expect(launcher.activeCount()).toBe(0);
    expect(await launcher.launch({ owner: LOCAL_OWNER, runId: "run-early", stageId: "s", rootDir })).toEqual({ type: "succeeded" });
  }, 20_000);

  it("with two slots and four launches two run and a finished launch wakes the oldest waiter", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "sf-launch-fifo-"));
    const launcher = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "400", MOCK_EXIT_CODE: "0" },
      maxActiveStageProcesses: 2,
    });
    const started: string[] = [];
    const seen = new Set<string>();
    const watch = setInterval(() => {
      for (const entry of launcher.getActiveStageProcesses()) {
        if (!seen.has(entry.stageId)) {
          seen.add(entry.stageId);
          started.push(entry.stageId);
        }
      }
    }, 5);
    const all = ["a", "b", "c", "d"].map((stageId) =>
      launcher.launch({ owner: LOCAL_OWNER, runId: "run-fifo", stageId, rootDir }),
    );
    await until(() => launcher.activeCount() === 2);
    expect(started.slice().sort()).toEqual(["a", "b"]);
    const results = await Promise.all(all);
    clearInterval(watch);
    expect(results.every((r) => r.type === "succeeded")).toBe(true);
    expect(started.slice(2)).toEqual(["c", "d"]);
    expect(launcher.activeCount()).toBe(0);
  }, 20_000);

  it("a cancelled run's waiters get failed and hold no slot", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "sf-launch-cancelwait-"));
    const launcher = new StageProcessLauncher({
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "400", MOCK_EXIT_CODE: "0" },
      maxActiveStageProcesses: 1,
    });
    const holder = launcher.launch({ owner: LOCAL_OWNER, runId: "run-h", stageId: "h", rootDir });
    await until(() => launcher.activeCount() === 1);
    const waiter = launcher.launch({ owner: LOCAL_OWNER, runId: "run-w", stageId: "w", rootDir });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await launcher.cancelRun("run-w", 500);
    expect(await waiter).toEqual({ type: "failed", reason: "cancelled" });
    expect((await holder).type).toBe("succeeded");
    const after = await launcher.launch({ owner: LOCAL_OWNER, runId: "run-after", stageId: "x", rootDir });
    expect(after.type).toBe("succeeded");
  }, 20_000);
});
