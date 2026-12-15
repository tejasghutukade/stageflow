import { describe, expect, it } from "vitest";
import type { RunDetail } from "../src/runstore/port.js";
import type { RunStore } from "../src/runstore/port.js";
import { createRunChangeBus, wrapRunStoreWithChangeBus } from "../src/runtime/runChangeBus.js";
import { POLL_INTERVAL_MS, waitRun } from "../src/runread/waitRun.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

function detail(status: RunDetail["status"]): RunDetail {
  return {
    run_id: "run-1",
    pipeline_id: "p",
    status,
    created_at: "2026-01-01T00:00:00.000Z",
    binding: { kind: "unbound" },
    task_yaml: "id: t\ngoal: g\n",
    stages: [],
    pipeline_track: { nodes: [], edges: [] },
    feedback_loops: [],
  } as RunDetail;
}

describe("waitRun with a change bus", () => {
  it("wakes on a bus event before the poll interval", async () => {
    let status: RunDetail["status"] = "running";
    const stub = { readRun: async () => detail(status) };
    const bus = createRunChangeBus();
    const store = wrapRunStoreWithChangeBus(stub as unknown as RunStore, bus);
    const pending = waitRun({ owner: LOCAL_OWNER, store, runId: "run-1", until: "terminal", timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    status = "succeeded";
    bus.emit({ runId: "run-1", kind: "status" });
    const result = await pending;
    expect(result).toMatchObject({ ok: true, reason: "terminal" });
    expect(result.ok && result.elapsed_ms).toBeLessThan(POLL_INTERVAL_MS);
  });

  it("ignores events for another run and unsubscribes when done", async () => {
    let status: RunDetail["status"] = "running";
    const stub = { readRun: async () => detail(status) };
    const bus = createRunChangeBus();
    const store = wrapRunStoreWithChangeBus(stub as unknown as RunStore, bus);
    const pending = waitRun({ owner: LOCAL_OWNER, store, runId: "run-1", until: "terminal", timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    bus.emit({ runId: "other", kind: "status" });
    status = "succeeded";
    const result = await pending;
    expect(result).toMatchObject({ ok: true, reason: "terminal" });
    const listeners = (bus as unknown as { listeners: Set<unknown> }).listeners;
    expect(listeners.size).toBe(0);
  });
});
