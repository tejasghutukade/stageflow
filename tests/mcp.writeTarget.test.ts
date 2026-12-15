import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { startUiServer } from "../src/server/http.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { workspaceCatalogPath } from "../src/project/workspaceCatalog.js";
import { mcpCall } from "./helpers/mcpCall.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
const exists = (p: string) => access(p).then(() => true, () => false);

describe("MCP write tools target the Host workspace", () => {
  let home: string;
  let unrelated: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "sf-wt-home-"));
    unrelated = await mkdtemp(path.join(tmpdir(), "sf-wt-cwd-"));
    prevHome = process.env.STAGEFLOW_HOME;
    process.env.STAGEFLOW_HOME = home;
    resetGlobalStageflowHomeForTests();
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.STAGEFLOW_HOME;
    else process.env.STAGEFLOW_HOME = prevHome;
    resetGlobalStageflowHomeForTests();
    await rm(home, { recursive: true, force: true });
    await rm(unrelated, { recursive: true, force: true });
  });

  async function withHost(fn: (base: string, store: ReturnType<typeof createRunStore>) => Promise<void>) {
    const store = createRunStore({ rootDir: path.join(home, "store") });
    const { server } = await startUiServer({
      agent: scriptedFakeAgent([]),
      cwd: unrelated,
      store,
      port: 0,
      uiDistDir: path.join(home, "missing-ui"),
      mcpStateless: true,
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("address");
    try {
      await fn(`http://127.0.0.1:${address.port}`, store);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await store.close();
    }
  }

  it("write_pipeline without project_root lands in workspace, not the Host cwd, and names project and link", async () => {
    await withHost(async (base) => {
      const result = await mcpCall(base, "write_pipeline", {
        mode: "create",
        directory: "pipelines",
        id: "wt-demo",
        model: "anthropic/claude-sonnet-4-5",
        allow_invalid: true,
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const workspace = workspaceCatalogPath();
      expect(result.payload.project_root).toBe("workspace");
      expect(await realpathOf(result.payload.project_path)).toBe(await realpathOf(workspace));
      expect(result.payload.console_url).toBe(`${base}/#/pipelines/wt-demo`);
      expect(await exists(path.join(workspace, "pipelines", "wt-demo.pipeline.yaml"))).toBe(true);
      expect(await exists(path.join(unrelated, "pipelines", "wt-demo.pipeline.yaml"))).toBe(false);
    });
  });

  it("write_task without project_root lands in workspace and names the project", async () => {
    await withHost(async (base) => {
      const result = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "wt-task",
        goal: "Check the target",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(result.payload.project_root).toBe("workspace");
      expect(await exists(path.join(workspaceCatalogPath(), "tasks", "wt-task.task.yaml"))).toBe(true);
      expect(await exists(path.join(unrelated, "tasks", "wt-task.task.yaml"))).toBe(false);
    });
  });

  it("read_pipeline without project_root reads the workspace pipeline that write_pipeline created", async () => {
    await withHost(async (base) => {
      const created = await mcpCall(base, "write_pipeline", {
        mode: "create",
        directory: "pipelines",
        id: "read-demo",
        model: "anthropic/claude-sonnet-4-5",
        allow_invalid: true,
      });
      expect(created.isError, JSON.stringify(created.content)).toBe(false);
      const read = await mcpCall(base, "read_pipeline", { path: "pipelines/read-demo.pipeline.yaml", view: "package" });
      expect(read.isError, JSON.stringify(read.content)).toBe(false);
      expect(JSON.stringify(read.payload)).toContain("read-demo");
    });
  });

  it("read_pipeline dag and validate without project_root find a workspace pipeline even with a registered project", async () => {
    await withHost(async (base, store) => {
      const workspace = workspaceCatalogPath();
      await mkdir(path.join(workspace, "pipelines"), { recursive: true });
      await writeFile(
        path.join(workspace, "pipelines", "dag-demo.pipeline.yaml"),
        [
          "id: dag-demo",
          "stages:",
          "  - id: only",
          "    model: anthropic/claude-sonnet-4-5",
          "    system_prompt: Do the thing.",
          "    io:",
          "      input: { schema: { type: object } }",
          "      output: { schema: { type: object } }",
          "",
        ].join("\n"),
      );
      const registered = await mkdtemp(path.join(tmpdir(), "sf-wt-reg-"));
      try {
        await store.ensureProject(LOCAL_OWNER, registered);
        const dag = await mcpCall(base, "read_pipeline", { path: "pipelines/dag-demo.pipeline.yaml", view: "dag" });
        expect(dag.isError, JSON.stringify(dag.content)).toBe(false);
        expect(JSON.stringify(dag.payload)).toContain("dag-demo");
        const validated = await mcpCall(base, "validate", {
          kind: "pipeline",
          pipeline: "pipelines/dag-demo.pipeline.yaml",
        });
        expect(validated.isError, JSON.stringify(validated.content)).toBe(false);
        expect(JSON.stringify(validated.payload)).not.toContain("not found");
        await mkdir(path.join(workspace, "tasks"), { recursive: true });
        await writeFile(path.join(workspace, "tasks", "dag-task.task.yaml"), "id: dag-task\ngoal: g\n");
        const started = await mcpCall(base, "start_run", {
          pipeline: "pipelines/dag-demo.pipeline.yaml",
          task_path: "tasks/dag-task.task.yaml",
        });
        expect(started.isError, JSON.stringify(started.content)).toBe(false);
        expect(started.payload.project_root).toBe("workspace");
        const registeredDag = await mcpCall(base, "read_pipeline", {
          path: "pipelines/dag-demo.pipeline.yaml",
          view: "dag",
          project_root: registered,
        });
        expect(registeredDag.isError).toBe(true);
      } finally {
        await rm(registered, { recursive: true, force: true });
      }
    });
  });

  it("without project_root the sole registered project wins when it has the named pipeline, even if the workspace has one too", async () => {
    await withHost(async (base, store) => {
      const pipelineYaml = (id: string) =>
        [
          `id: ${id}`,
          "stages:",
          "  - id: only",
          "    model: anthropic/claude-sonnet-4-5",
          "    system_prompt: Do the thing.",
          "    io:",
          "      input: { schema: { type: object } }",
          "      output: { schema: { type: object } }",
          "",
        ].join("\n");
      const workspace = workspaceCatalogPath();
      await mkdir(path.join(workspace, "pipelines"), { recursive: true });
      await writeFile(path.join(workspace, "pipelines", "both.pipeline.yaml"), pipelineYaml("from-workspace"));
      const registered = await mkdtemp(path.join(tmpdir(), "sf-wt-reg-"));
      try {
        await mkdir(path.join(registered, "pipelines"), { recursive: true });
        await writeFile(path.join(registered, "pipelines", "both.pipeline.yaml"), pipelineYaml("from-registered"));
        await store.ensureProject(LOCAL_OWNER, registered);
        const dag = await mcpCall(base, "read_pipeline", { path: "pipelines/both.pipeline.yaml", view: "dag" });
        expect(dag.isError, JSON.stringify(dag.content)).toBe(false);
        expect(JSON.stringify(dag.payload)).toContain("from-registered");
      } finally {
        await rm(registered, { recursive: true, force: true });
      }
    });
  });

  it("without project_root a path that escapes the workspace never selects the workspace", async () => {
    await withHost(async (base, store) => {
      const workspace = workspaceCatalogPath();
      await mkdir(workspace, { recursive: true });
      const outside = path.join(path.dirname(workspace), "outside.pipeline.yaml");
      await writeFile(outside, "id: outside\nstages: []\n");
      const registered = await mkdtemp(path.join(tmpdir(), "sf-wt-reg-"));
      try {
        await store.ensureProject(LOCAL_OWNER, registered);
        const dag = await mcpCall(base, "read_pipeline", {
          path: `../${path.basename(outside)}`,
          view: "dag",
        });
        expect(dag.isError).toBe(true);
        expect(JSON.stringify(dag.payload)).not.toContain("project_root workspace");
      } finally {
        await rm(registered, { recursive: true, force: true });
        await rm(outside, { force: true });
      }
    });
  });

  it("an explicit workspace id and an explicit registered path are both honored", async () => {
    await withHost(async (base) => {
      const named = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "named-task",
        goal: "g",
        project_root: "workspace",
      });
      expect(named.payload.project_root).toBe("workspace");
      const other = await mkdtemp(path.join(tmpdir(), "sf-wt-other-"));
      try {
        const explicit = await mcpCall(base, "write_task", {
          mode: "create",
          directory: "tasks",
          id: "path-task",
          goal: "g",
          project_root: other,
        });
        expect(explicit.isError).toBe(false);
        expect(await exists(path.join(other, "tasks", "path-task.task.yaml"))).toBe(true);
        expect(explicit.payload.project_root).not.toBe("workspace");
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    });
  });
});

async function realpathOf(p: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(p).catch(() => p);
}
