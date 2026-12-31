import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { runRunCommand } from "../src/cli/runCommand.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { startUiServer } from "../src/server/http.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { closeServer } from "./helpers/closeServer.js";
import { mcpCall } from "./helpers/mcpCall.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const dirs: string[] = [];
let base = "";
let close: () => Promise<void>;
let alpha = "";
let beta = "";
let workspace = "";

async function project(parent: string, name: string, tasks: Record<string, string>): Promise<string> {
  const root = path.join(parent, name);
  await mkdir(path.join(root, "pipelines"), { recursive: true });
  await mkdir(path.join(root, "tasks"), { recursive: true });
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
  await writeFile(
    path.join(root, "pipelines", `${name}.pipeline.yaml`),
    `id: ${name}-pipe\nstages:\n  - id: write\n    system_prompt: Write.\n    model: anthropic/claude-sonnet-4-5\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n`,
  );
  for (const [file, id] of Object.entries(tasks)) {
    await writeFile(path.join(root, "tasks", file), `id: ${id}\ngoal: Goal of ${id} in ${name}\n`);
  }
  return root;
}

beforeEach(async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "sf-mismatch-"));
  const home = await mkdtemp(path.join(tmpdir(), "sf-mismatch-home-"));
  dirs.push(parent, home);
  clearFindProjectRootCacheForTests();
  alpha = await project(parent, "alpha", { "e2e.task.yaml": "e2e" });
  beta = await project(parent, "beta", {});
  const store = createRunStore({ rootDir: home });
  bindStageflowHomeForTests(home);
  workspace = path.join(home, "workspace");
  await store.ensureProject(LOCAL_OWNER, alpha);
  await store.ensureProject(LOCAL_OWNER, beta);
  const started = await startUiServer({
    agent: scriptedFakeAgent([]),
    cwd: alpha,
    rootDir: home,
    store,
    port: 0,
    mcpStateless: true,
    uiDistDir: path.join(home, "missing-ui"),
  });
  const address = started.server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  base = `http://127.0.0.1:${address.port}`;
  close = () => closeServer(started.server);
});

afterEach(async () => {
  await close();
  clearFindProjectRootCacheForTests();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

async function start(task: string, pipeline: string, projectRoot: string) {
  const res = await fetch(`${base}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task, pipeline, project_root: projectRoot }),
  });
  return { status: res.status, body: (await res.json()) as { error?: string; code?: string } };
}

describe("POST /api/runs with a task and pipeline from different projects", () => {
  it("says they are incompatible and names both projects", async () => {
    const res = await start("tasks/e2e.task.yaml", "pipelines/beta.pipeline.yaml", beta);
    expect(res).toEqual({
      status: 400,
      body: {
        code: "task_project_mismatch",
        error:
          'Task "e2e" can\'t run with pipeline "beta-pipe": they belong to different projects (alpha and beta). Pick a task from beta.',
      },
    });
  });

  it("runs the selected project's task when both have one at the same path", async () => {
    await writeFile(path.join(beta, "tasks", "e2e.task.yaml"), "id: beta-e2e\ngoal: Goal in beta\n");
    const res = await start("tasks/e2e.task.yaml", "pipelines/beta.pipeline.yaml", beta);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const runId = (res.body as { runId: string }).runId;
    const run = JSON.stringify(await (await fetch(`${base}/api/runs/${runId}`)).json());
    expect(run).toContain("beta-e2e");
    expect(run).not.toContain("in alpha");
  });

  it("keeps Task not found for a task no project has", async () => {
    const res = await start("tasks/nope.task.yaml", "pipelines/beta.pipeline.yaml", beta);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: "task_not_found", error: "Task not found: tasks/nope.task.yaml" });
  });

  it("does not read outside another project", async () => {
    const res = await start("../alpha/tasks/e2e.task.yaml", "pipelines/beta.pipeline.yaml", beta);
    expect(res.body.code).toBe("path_outside_project_root");
  });

  it("does not blame the project when the pipeline is missing too", async () => {
    const res = await start("tasks/e2e.task.yaml", "pipelines/nope.pipeline.yaml", beta);
    expect(res.body.code).toBe("task_not_found");
  });
});

describe("MCP start_run with a task and pipeline from different projects", () => {
  it("says they are incompatible and names both projects", async () => {
    const res = await mcpCall(base, "start_run", {
      task_path: "tasks/e2e.task.yaml",
      pipeline: "pipelines/beta.pipeline.yaml",
      project_root: beta,
    });
    expect(res.isError).toBe(true);
    expect(res.payload).toMatchObject({
      status: 400,
      code: "task_project_mismatch",
      error:
        'Task "e2e" can\'t run with pipeline "beta-pipe": they belong to different projects (alpha and beta). Pick a task from beta.',
    });
  });

  it("keeps Task not found for a task no project has", async () => {
    const res = await mcpCall(base, "start_run", {
      task_path: "tasks/nope.task.yaml",
      pipeline: "pipelines/beta.pipeline.yaml",
      project_root: beta,
    });
    expect(res.payload.code).toBe("task_not_found");
  });
});

describe("sf run --project-root workspace", () => {
  it("starts the workspace's task and pipeline", async () => {
    const pipeline = await readFile(path.join(beta, "pipelines", "beta.pipeline.yaml"), "utf8");
    await writeFile(path.join(workspace, "w.pipeline.yaml"), pipeline);
    await writeFile(path.join(workspace, "w.task.yaml"), "id: w\ngoal: Goal in the workspace\n");
    const lines: string[] = [];
    await runRunCommand(
      ["--task", "w.task.yaml", "--pipeline", "w.pipeline.yaml", "--project-root", "workspace", "--json"],
      {
        cwd: alpha,
        hostBaseUrl: base,
        ensureService: async () => ({ ok: true, alreadyRunning: true }),
        io: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
      },
    );
    const out = JSON.parse(lines.join("\n")) as { runId?: string; run_id?: string };
    const runId = out.runId ?? out.run_id;
    expect(runId, lines.join("\n")).toBeDefined();
    const run = JSON.stringify(await (await fetch(`${base}/api/runs/${runId}`)).json());
    expect(run).toContain("Goal in the workspace");
  });
});
