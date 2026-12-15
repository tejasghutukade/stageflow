import { Effect, Fiber, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { waitingGatesStream } from "../src/runread/waitingGates.js";
import type { RunDetail, RunStore } from "../src/runstore/port.js";
import { createRunChangeBus, wrapRunStoreWithChangeBus } from "../src/runtime/runChangeBus.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

function detail(waiting: boolean): RunDetail {
  return {
    run_id: "run-1",
    pipeline_id: "p",
    status: "running",
    created_at: "2026-01-01T00:00:00.000Z",
    binding: { kind: "unbound" },
    task_yaml: "id: t\ngoal: g\n",
    waiting_stage_id: waiting ? "clarify" : undefined,
    waiting_stage_ids: waiting ? ["clarify"] : undefined,
    stages: waiting
      ? [
          {
            stage_id: "clarify",
            status: "waiting_for_input",
            events: [],
            envelope: null,
            artifacts: [],
            attempt_count: 1,
            pending_prompt: { kind: "free_text", id: "p1", message: "name?" },
          },
        ]
      : [],
    pipeline_track: { nodes: [], edges: [] },
    feedback_loops: [],
  } as unknown as RunDetail;
}

describe("waitingGatesStream", () => {
  it("emits the current gates then re-projects on a waiting event only", async () => {
    let waiting = false;
    const stub = { readRun: async () => detail(waiting) };
    const bus = createRunChangeBus();
    const store = wrapRunStoreWithChangeBus(stub as unknown as RunStore, bus);
    const seen: Array<Array<Record<string, unknown>>> = [];
    const fiber = Effect.runFork(
      waitingGatesStream(store, LOCAL_OWNER, "run-1").pipe(Stream.runForEach((gates) => Effect.sync(() => void seen.push(gates)))),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen).toEqual([[]]);
    bus.emit({ runId: "run-1", kind: "status" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen.length).toBe(1);
    waiting = true;
    bus.emit({ runId: "run-1", kind: "waiting" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen.length).toBe(2);
    expect(seen[1]).toMatchObject([{ runId: "run-1", stageId: "clarify", waiting_prompt_id: "p1" }]);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect((bus as unknown as { listeners: Set<unknown> }).listeners.size).toBe(0);
  });
});
