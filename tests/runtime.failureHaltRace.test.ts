import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StagePort, StageRunInput } from "../src/agent/port.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildPipelineDagSnapshotFromLoaded } from "../src/runstore/pipelineDagSnapshot.js";
import { loadTaskFromYaml } from "../src/config/loadTask.js";
import { runPipelineDag } from "../src/runtime/pipelineScheduler.js";
import { loadPipeline } from "../src/config/loadPipeline.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

function agentFor(failing: string, started: string[]): StagePort {
  return {
    openStage(input: StageRunInput) {
      const id = input.stage.id;
      started.push(id);
      return {
        async next() {
          if (id === failing) {
            return {
              status: "completed" as const,
              result: { ok: false as const, reason: "boom" },
            };
          }
          if (id === "branch-a") {
            await new Promise((r) => setTimeout(r, 100));
          }
          const envelope: StageEnvelope = {
            status: "success",
            summary: `${id}-ok`,
            artifacts: [],
            payload: {},
          };
          return {
            status: "completed" as const,
            result: { ok: true as const, envelope },
          };
        },
        async close() {},
      };
    },
    async runStage(input) {
      const handle = this.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") {
        return { ok: false, reason: "unexpected wait" };
      }
      return event.result;
    },
  };
}

describe("failure halts scheduling before skipped writes finish", () => {
  it("does not start a join after an unaccepted sibling failure", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-halt-race-"));
    const inner = createRunStore({ rootDir: root });
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== "appendStageEvent") return value;
        return async (...args: Parameters<typeof inner.appendStageEvent>) => {
          if (args[3].event === "skipped") {
            await new Promise((r) => setTimeout(r, 200));
          }
          return inner.appendStageEvent(...args);
        };
      },
    });
    const taskYaml = await readFile(SAMPLE_TASK, "utf8");
    const task = loadTaskFromYaml(taskYaml, "sample");
    const loaded = await loadPipeline(pipelinePath("two-sequential-forks-join"), {
      cwd: fixtures,
    });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: loaded.pipeline.id,
      taskYaml,
      taskId: task.id,
      pipelineDag: buildPipelineDagSnapshotFromLoaded(loaded),
    });
    const started: string[] = [];
    const result = await runPipelineDag({
      prepared: {
        entryOwner: LOCAL_OWNER,
        task,
        loaded,
        run: { owner: LOCAL_OWNER, runId: run.runId, workspaceDir: run.workspaceDir },
        agent: agentFor("branch-b", started),
        store,
        cwd: fixtures,
      },
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });
    expect(started).toContain("branch-b");
    expect(started).not.toContain("join-doc");
    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const join = detail.stages.find((st) => st.stage_id === "join-doc");
    expect(join?.events.map((e) => e.event) ?? []).not.toContain("started");
    expect(result.reason).not.toMatch(/missing envelope/);
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("failed");
  });
});
