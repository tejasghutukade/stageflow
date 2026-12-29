import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { startUiServer } from "../src/server/http.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { placeGuideWriteArgs } from "../src/guide/writeRoot.js";
import { forbiddenWriteTarget } from "../src/agents/policy.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { mcpCall } from "./helpers/mcpCall.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
const MODEL = "anthropic/claude-sonnet-4-5";

const REQUIRED_IO = {
  io: {
    input: { schema: { type: "object" } },
    output: { schema: { type: "object" } },
  },
};

async function withAuthoringServer(
  fn: (ctx: { base: string; root: string; close: () => Promise<void> }) => Promise<void>,
) {
  const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-authoring-"));
  const { root, cleanup } = await initTempGitRepo();
  await writeFile(
    path.join(root, "stageflow.yaml"),
  `version: 1
catalog:
  pipelines:
    - pipelines
  tasks:
    - tasks
`,
  );
  clearFindProjectRootCacheForTests();
  const store = createRunStore({ rootDir: storeRoot });
  await store.ensureProject(LOCAL_OWNER, root);
  const { server } = await startUiServer({
    agent: scriptedFakeAgent([]),
    cwd: root,
    store,
    port: 0,
    uiDistDir: path.join(storeRoot, "missing-ui"),
    mcpStateless: true,
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("address");
  const base = `http://127.0.0.1:${address.port}`;
  const close = async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await store.close();
    clearFindProjectRootCacheForTests();
    await cleanup();
  };
  try {
    await fn({ base, root, close });
  } finally {
    await close();
  }
}

describe("consolidated authoring MCP tools", () => {
  it("write_task without a pipeline creates a standalone task file", async () => {
    await withAuthoringServer(async ({ base }) => {
      const created = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "solo-task",
        goal: "Ship consolidated tools",
      });
      expect(created.isError).toBe(false);
      expect(created.payload.task).toMatchObject({
        id: "solo-task",
        path: "tasks/solo-task.task.yaml",
      });
    });
  });

  it("standalone write_task create and update round-trip input", async () => {
    await withAuthoringServer(async ({ base }) => {
      const created = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "input-task",
        goal: "Try input",
        body: { input: { kind: "feature" } },
      });
      expect(created.isError).toBe(false);
      const taskFile = path.join(
        created.payload.project_path as string,
        created.payload.task.path as string,
      );
      expect(await readFile(taskFile, "utf8")).toContain("kind: feature");

      const updated = await mcpCall(base, "write_task", {
        mode: "update",
        id: "input-task",
        goal: "Try input",
        patch: { input: { kind: "bug" } },
      });
      expect(updated.isError).toBe(false);
      expect(await readFile(taskFile, "utf8")).toContain("kind: bug");

      const cleared = await mcpCall(base, "write_task", {
        mode: "update",
        id: "input-task",
        goal: "Try input",
        patch: { input: null },
      });
      expect(cleared.isError).toBe(false);
      expect(await readFile(taskFile, "utf8")).not.toContain("kind:");
    });
  });

  it("standalone write_task create and update round-trip binding fields", async () => {
    await withAuthoringServer(async ({ base }) => {
      const created = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "binding-task",
        goal: "Try binding fields",
        body: {
          checkout: { branch: "feature/task" },
          run_branch_template: "stageflow/run-<runId>",
          git_identity: { name: "Bot", email: "bot@example.com" },
        },
      });
      expect(created.isError).toBe(false);
      const taskFile = path.join(
        created.payload.project_path as string,
        created.payload.task.path as string,
      );
      const yaml = await readFile(taskFile, "utf8");
      expect(yaml).toContain("branch: feature/task");
      expect(yaml).toContain("run_branch_template:");
      expect(yaml).toContain("git_identity:");

      const updated = await mcpCall(base, "write_task", {
        mode: "update",
        id: "binding-task",
        goal: "Try binding fields",
        patch: {
          run_branch_template: "stageflow/flaky-<runId>",
          git_identity: null,
        },
      });
      expect(updated.isError).toBe(false);
      const after = await readFile(taskFile, "utf8");
      expect(after).toContain("flaky-<runId>");
      expect(after).not.toContain("git_identity:");
    });
  });

  it("standalone write_task rejects invalid binding field shapes", async () => {
    await withAuthoringServer(async ({ base }) => {
      const badCheckout = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "bad-checkout",
        goal: "g",
        body: { checkout: { branch: 1 } },
      });
      expect(badCheckout.isError).toBe(true);
      expect(badCheckout.payload.error).toContain("checkout.branch");

      const badTemplate = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "bad-template",
        goal: "g",
        body: { run_branch_template: 9 },
      });
      expect(badTemplate.isError).toBe(true);
      expect(badTemplate.payload.error).toContain("run_branch_template");

      const badIdentity = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "bad-identity",
        goal: "g",
        body: { git_identity: {} },
      });
      expect(badIdentity.isError).toBe(true);
      expect(badIdentity.payload.error).toContain("git_identity");
    });
  });

  it("standalone write_task update rolls back checkout against repository", async () => {
    await withAuthoringServer(async ({ base, root }) => {
      await mkdir(path.join(root, "tasks"), { recursive: true });
      const taskPath = path.join(root, "tasks", "repo-mcp.task.yaml");
      await writeFile(
        taskPath,
        ["id: repo-mcp", "goal: Clone", "repository: acme/api", "ref: main", ""].join("\n"),
      );
      const conflict = await mcpCall(base, "write_task", {
        mode: "update",
        id: "repo-mcp",
        goal: "Clone",
        patch: { checkout: { branch: "feature/x" } },
      });
      expect(conflict.isError).toBe(true);
      const onDisk = await readFile(taskPath, "utf8");
      expect(onDisk).not.toContain("branch:");
    });
  });

  it("standalone write_task rejects unknown body keys", async () => {
    await withAuthoringServer(async ({ base }) => {
      const result = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "bad-body",
        goal: "g",
        body: { bogus: 1 },
      });
      expect(result.isError).toBe(true);
      expect(result.payload.error).toContain("bogus");
    });
  });

  it("standalone write_task create rejects patch and update accepts body.input", async () => {
    await withAuthoringServer(async ({ base }) => {
      const patchOnCreate = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "no-patch",
        goal: "g",
        patch: { input: { k: 1 } },
      });
      expect(patchOnCreate.isError).toBe(true);
      expect(patchOnCreate.payload.error).toContain("patch");

      const created = await mcpCall(base, "write_task", {
        mode: "create",
        directory: "tasks",
        id: "body-update",
        goal: "g",
      });
      expect(created.isError).toBe(false);
      const taskFile = path.join(
        created.payload.project_path as string,
        created.payload.task.path as string,
      );

      const updated = await mcpCall(base, "write_task", {
        mode: "update",
        id: "body-update",
        goal: "g",
        body: { input: { via: "body" } },
      });
      expect(updated.isError).toBe(false);
      expect(await readFile(taskFile, "utf8")).toContain("via: body");
    });
  });

  it("write_pipeline create requires directory or path", async () => {
    await withAuthoringServer(async ({ base }) => {
      const result = await mcpCall(base, "write_pipeline", {
        mode: "create",
        pipeline: {
          id: "orphan",
          model: MODEL,
          stages: [{ id: "only", system_prompt: "Work", model: MODEL }],
        },
      });
      expect(result.isError).toBe(true);
      const text = result.content.find((block) => block.type === "text")?.text ?? "";
      expect(text).toContain("directory or path is required");
    });
  });

  it("write_pipeline create rejects mismatched id and pipeline.id", async () => {
    await withAuthoringServer(async ({ base }) => {
      const result = await mcpCall(base, "write_pipeline", {
        mode: "create",
        directory: "pipelines",
        id: "a",
        pipeline: {
          id: "b",
          model: MODEL,
          stages: [{ id: "only", system_prompt: "Work", model: MODEL }],
        },
      });
      expect(result.isError).toBe(true);
      const text = result.content.find((block) => block.type === "text")?.text ?? "";
      expect(text).toContain("pipeline.id");
    });
  });

  it("write_pipeline create accepts pipeline.id without a top-level id", async () => {
    await withAuthoringServer(async ({ base }) => {
      const created = await mcpCall(base, "write_pipeline", {
        mode: "create",
        directory: "pipelines",
        pipeline: {
          id: "pkg-demo",
          model: MODEL,
          stages: [{ id: "only", system_prompt: "Work", model: MODEL }],
        },
        allow_invalid: true,
      });
      expect(created.isError).toBe(false);
      expect(created.payload.pipelinePath).toBe("pipelines/pkg-demo.pipeline.yaml");
      const pipelineFile = path.join(
        created.payload.project_path as string,
        created.payload.pipelinePath as string,
      );
      expect(await readFile(pipelineFile, "utf8")).toContain("id: pkg-demo");
    });
  });

  it("write_stage rejects patch and content together", async () => {
    await withAuthoringServer(async ({ base }) => {
      const result = await mcpCall(base, "write_stage", {
        mode: "update",
        path: "stages/x.yaml",
        id: "x",
        patch: { system_prompt: "a" },
        content: "id: x\n",
      });
      expect(result.isError).toBe(true);
    });
  });

  it("write_stage standalone create returns stage_EXISTS on duplicate id", async () => {
    await withAuthoringServer(async ({ base }) => {
      const first = await mcpCall(base, "write_stage", {
        mode: "create",
        pipeline_directory: "stages",
        filename: "a.yaml",
        id: "alpha",
        system_prompt: "One",
        model: MODEL,
      });
      expect(first.isError).toBe(false);
      const dup = await mcpCall(base, "write_stage", {
        mode: "create",
        pipeline_directory: "stages",
        filename: "b.yaml",
        id: "alpha",
        system_prompt: "Two",
        model: MODEL,
      });
      expect(dup.isError).toBe(true);
      expect(dup.payload.code).toBe("stage_EXISTS");
    });
  });

  it("validate kind draft mirrors former validate_catalog_draft", async () => {
    await withAuthoringServer(async ({ base }) => {
      const valid = await mcpCall(base, "validate", {
        kind: "draft",
        draft: {
          pipeline: {
            id: "inline-demo",
            stages: [{ id: "plan", system_prompt: "Do work", model: MODEL, ...REQUIRED_IO }],
          },
        },
      });
      expect(valid.isError).toBe(false);
      expect(valid.payload.ok).toBe(true);
    });
  });

  it("Guide placement matches standalone create_stage_file for write_stage", () => {
    const placed = placeGuideWriteArgs("write_stage", {
      mode: "create",
      pipeline_directory: "/elsewhere",
      filename: "review.yaml",
      id: "policy-check",
      system_prompt: "Review",
    });
    expect(placed).toEqual({
      ok: true,
      args: {
        mode: "create",
        pipeline_directory: "pipelines/policy-check",
        filename: "review.yaml",
        id: "policy-check",
        system_prompt: "Review",
      },
    });
  });

  it("write_stage content mode refuses agents/ paths for agent callers", () => {
    const home = process.env.STAGEFLOW_HOME ?? path.join(tmpdir(), "sf-home");
    const forbidden = forbiddenWriteTarget("/proj", home, "write_stage", {
      path: "agents/support.agent.yaml",
      mode: "update",
      content: "id: support\n",
    });
    expect(forbidden).toBe("agents/support.agent.yaml");
  });
});