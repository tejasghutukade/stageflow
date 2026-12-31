import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_QUEUED_RUNS, maxQueuedRuns, startQueueDecision } from "./useStartRunForm";
import { defaultStartPair, pairGapMessage, projectNames, startCliLine } from "./projectPair";

describe("startQueueDecision", () => {
  it("starts immediately when a slot is free", () => {
    expect(
      startQueueDecision({ slotsAvailable: 1, queuedCount: 0, maxQueued: DEFAULT_MAX_QUEUED_RUNS }),
    ).toEqual({ queueFull: false, queueLabel: null });
  });

  it("allows Start and names the queue position when slots are full but the queue has room", () => {
    expect(
      startQueueDecision({ slotsAvailable: 0, queuedCount: 2, maxQueued: DEFAULT_MAX_QUEUED_RUNS }),
    ).toEqual({ queueFull: false, queueLabel: "will queue (position 3)" });
  });

  it("disables Start when the queue is full", () => {
    expect(
      startQueueDecision({ slotsAvailable: 0, queuedCount: 2, maxQueued: 2 }),
    ).toEqual({ queueFull: true, queueLabel: null });
  });

  it("disables Start when slots are full and the host queue limit is zero", () => {
    expect(startQueueDecision({ slotsAvailable: 0, queuedCount: 0, maxQueued: 0 })).toEqual({
      queueFull: true,
      queueLabel: null,
    });
  });

  it("reads maxQueued from health and otherwise uses the host default", () => {
    expect(maxQueuedRuns(null)).toBe(DEFAULT_MAX_QUEUED_RUNS);
    expect(maxQueuedRuns({ config: { maxQueued: 4 } })).toBe(4);
    expect(maxQueuedRuns({ config: { maxQueued: 0 } })).toBe(0);
  });
});

const task = (path: string, project_root: string) => ({ path, project_root, id: path, goal: path });
const pipe = (path: string, project_root: string) => ({ path, project_root, id: path, stages: [] });

describe("defaultStartPair", () => {
  const tasks = [task("tasks/a.yaml", "/e2e"), task("tasks/b.yaml", "workspace")];
  const pipelines = [pipe("pipelines/w.yaml", "workspace"), pipe("pipelines/e.yaml", "/e2e")];

  it("opens with a task and pipeline of one project", () => {
    const pair = defaultStartPair(tasks, pipelines, {});
    expect(pair.task).toBe(tasks[0]);
    expect(pair.pipeline).toBe(pipelines[1]);
  });

  it("takes the task from the requested pipeline's project", () => {
    expect(defaultStartPair(tasks, pipelines, { pipelinePath: "pipelines/w.yaml" })).toEqual({
      task: tasks[1],
      pipeline: pipelines[0],
    });
  });

  it("takes the pipeline from the requested task's project", () => {
    expect(defaultStartPair(tasks, pipelines, { taskPath: "tasks/b.yaml" })).toEqual({
      task: tasks[1],
      pipeline: pipelines[0],
    });
  });

  it("prefers the requested project", () => {
    expect(defaultStartPair(tasks, pipelines, { projectRoot: "workspace" })).toEqual({
      task: tasks[1],
      pipeline: pipelines[0],
    });
  });

  it("keeps the requested project's pipeline even when it has no task", () => {
    const both = [pipe("pipelines/same.yaml", "/e2e"), pipe("pipelines/same.yaml", "/bare")];
    expect(
      defaultStartPair(tasks, both, { pipelinePath: "pipelines/same.yaml", projectRoot: "/bare" }),
    ).toEqual({ pipeline: both[1] });
  });

  it("leaves one side empty when the two requests cannot pair", () => {
    expect(
      defaultStartPair(tasks, pipelines, { taskPath: "tasks/a.yaml", pipelinePath: "pipelines/w.yaml" }),
    ).toEqual({ pipeline: pipelines[0] });
  });

  it("is the first task and pipeline with one project", () => {
    expect(defaultStartPair([tasks[0]!], [pipelines[1]!], {})).toEqual({
      task: tasks[0],
      pipeline: pipelines[1],
    });
  });
});

describe("pairGapMessage", () => {
  const tasks = [task("tasks/a.yaml", "/home/me/e2e")];
  const pipelines = [pipe("pipelines/w.yaml", "workspace")];

  it("says why a task from another project leaves no pipeline", () => {
    expect(pairGapMessage(tasks, pipelines, tasks[0]!, null)).toBe(
      "e2e has no pipeline. Pick a task from another project: a run's task and pipeline come from one project.",
    );
  });

  it("asks for the other half from the same project", () => {
    expect(pairGapMessage(tasks, [...pipelines, pipe("p.yaml", "/home/me/e2e")], tasks[0]!, null)).toBe(
      "Pick a pipeline from e2e. A run's task and pipeline come from one project.",
    );
  });

  it("says nothing with one project or a whole pair", () => {
    expect(pairGapMessage(tasks, [], tasks[0]!, null)).toBeNull();
    expect(pairGapMessage(tasks, pipelines, tasks[0]!, pipe("p.yaml", "/home/me/e2e"))).toBeNull();
  });
});

describe("startCliLine", () => {
  it("is unchanged with one project", () => {
    expect(startCliLine("tasks/a.yaml", "p.yaml", "/work", false)).toBe(
      "sf run --task tasks/a.yaml --pipeline p.yaml",
    );
  });

  it("names the project when there are several, quoted for a shell", () => {
    expect(startCliLine("tasks/a.yaml", "p.yaml", "/My Work/e2e", true)).toBe(
      "sf run --task tasks/a.yaml --pipeline p.yaml --project-root '/My Work/e2e'",
    );
  });
});

describe("projectNames", () => {
  it("uses folder names, telling two alike apart by their parent", () => {
    expect([...projectNames(["workspace", "/a/app", "/b/app", "/c/site"]).values()]).toEqual([
      "Workspace",
      "a/app",
      "b/app",
      "site",
    ]);
  });
});
