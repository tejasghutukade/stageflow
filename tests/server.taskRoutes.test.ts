import { describe, expect, it } from "vitest";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { workspaceCatalogPath } from "../src/project/workspaceCatalog.js";
import { initTempGitRepo, withIsolatedHome } from "./helpers/projectContext.js";
import { startTestService } from "./helpers/testInProcessService.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
async function seedCatalog(root: string): Promise<void> {
  await mkdir(path.join(root, "tasks"), { recursive: true });
  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n",
  );
  await writeFile(
    path.join(root, "tasks", "my-task.task.yaml"),
    ["id: my-task", "# operator note", "goal: Say hello", "context: keep this", ""].join("\n"),
  );
}

async function withTaskService(
  fn: (ctx: {
    root: string;
    rootWire: string;
    baseUrl: string;
  }) => Promise<void>,
): Promise<void> {
  await withIsolatedHome(async () => {
    const { root, cleanup } = await initTempGitRepo();
    const homeRoot = await mkdtemp(path.join(tmpdir(), "sf-task-http-"));
    try {
      await seedCatalog(root);
      clearFindProjectRootCacheForTests();
      const store = createRunStore({ rootDir: homeRoot });
      await store.ensureProject(LOCAL_OWNER, root);
      const rootWire = await realpath(root);
      const service = await startTestService(store, scriptedFakeAgent([]), root);
      try {
        await fn({ root, rootWire, baseUrl: service.baseUrl });
      } finally {
        await service.stop();
      }
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
      await rm(homeRoot, { recursive: true, force: true });
    }
  });
}

describe("task HTTP routes", () => {
  it("POST /api/tasks without project_root writes to workspace catalog", () =>
    withTaskService(async ({ root, rootWire, baseUrl }) => {
      const created = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          directory: "tasks",
          id: "fresh-task",
          goal: "Ship it",
          context: "notes",
        }),
      });
      expect(created.status).toBe(201);
      const createdBody = (await created.json()) as {
        task: { id: string; goal: string; context?: string; path: string; project_root?: string };
      };
      expect(createdBody.task).toMatchObject({
        id: "fresh-task",
        goal: "Ship it",
        context: "notes",
        path: "tasks/fresh-task.task.yaml",
      });
      const workspaceRoot = workspaceCatalogPath();
      const onDisk = await readFile(
        path.join(workspaceRoot, "tasks/fresh-task.task.yaml"),
        "utf8",
      );
      expect(onDisk).toContain("goal: Ship it");
      await expect(
        access(path.join(root, "tasks/fresh-task.task.yaml")),
      ).rejects.toThrow();

      const detail = await fetch(`${baseUrl}/api/tasks/fresh-task`);
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as { task: { id: string; goal: string } };
      expect(detailBody.task).toMatchObject({
        id: "fresh-task",
        goal: "Ship it",
        path: "tasks/fresh-task.task.yaml",
      });

      const registeredDetail = await fetch(
        `${baseUrl}/api/tasks/my-task?project_root=${encodeURIComponent(rootWire)}`,
      );
      expect(registeredDetail.status).toBe(200);
      const registeredBody = (await registeredDetail.json()) as {
        task: { id: string; project_root: string };
      };
      expect(registeredBody.task).toMatchObject({
        id: "my-task",
        project_root: rootWire,
      });

      const list = await fetch(`${baseUrl}/api/tasks`);
      expect(list.status).toBe(200);
      const listed = (await list.json()) as { tasks: Array<{ id: string }> };
      expect(listed.tasks.map((task) => task.id)).toContain("fresh-task");
      expect(listed.tasks.map((task) => task.id)).toContain("my-task");
    }));

  it("POST and PUT /api/tasks round-trip run_branch_template, git_identity and object checkout", () =>
    withTaskService(async ({ root, baseUrl }) => {
      const created = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          directory: "tasks",
          id: "bound-fields-task",
          goal: "Ship it",
          checkout: { branch: "feature/task" },
          run_branch_template: "stageflow/run-<runId>",
          git_identity: { name: "Bot", email: "bot@example.com" },
        }),
      });
      expect(created.status).toBe(201);
      const onDisk = await readFile(
        path.join(workspaceCatalogPath(), "tasks/bound-fields-task.task.yaml"),
        "utf8",
      );
      expect(onDisk).toContain("branch: feature/task");
      expect(onDisk).toContain("run_branch_template:");
      expect(onDisk).toContain("git_identity:");

      const updated = await fetch(`${baseUrl}/api/tasks/bound-fields-task`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: "Ship it",
          run_branch_template: null,
          git_identity: null,
        }),
      });
      expect(updated.status).toBe(200);
      const after = await readFile(
        path.join(workspaceCatalogPath(), "tasks/bound-fields-task.task.yaml"),
        "utf8",
      );
      expect(after).not.toContain("run_branch_template:");
      expect(after).not.toContain("git_identity:");
      expect(after).toContain("branch: feature/task");
      await expect(access(path.join(root, "tasks/bound-fields-task.task.yaml"))).rejects.toThrow();
    }));

  it("POST /api/tasks rejects bad shapes for checkout, run_branch_template and git_identity", () =>
    withTaskService(async ({ baseUrl }) => {
      for (const [label, body] of [
        [
          "checkout",
          {
            directory: "tasks",
            id: "bad-checkout",
            goal: "g",
            checkout: { branch: 1 },
          },
        ],
        [
          "run_branch_template",
          {
            directory: "tasks",
            id: "bad-template",
            goal: "g",
            run_branch_template: 12,
          },
        ],
        [
          "git_identity",
          {
            directory: "tasks",
            id: "bad-identity",
            goal: "g",
            git_identity: {},
          },
        ],
      ] as const) {
        const res = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status, label).toBe(400);
      }
    }));

  it("PUT /api/tasks switches checkout, drops it, and omits without clearing", () =>
    withTaskService(async ({ rootWire, baseUrl }) => {
      const pathOnDisk = path.join(workspaceCatalogPath(), "tasks/checkout-morph.task.yaml");
      const created = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          directory: "tasks",
          id: "checkout-morph",
          goal: "Ship it",
          checkout: "local-path",
        }),
      });
      expect(created.status).toBe(201);

      const toObject = await fetch(`${baseUrl}/api/tasks/checkout-morph`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: "Ship it",
          checkout: { branch: "feature/morph", base: "main" },
        }),
      });
      expect(toObject.status).toBe(200);
      let onDisk = await readFile(pathOnDisk, "utf8");
      expect(onDisk).toContain("branch: feature/morph");
      expect(onDisk).not.toContain("local-path");

      const goalOnly = await fetch(`${baseUrl}/api/tasks/checkout-morph`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal: "Updated goal" }),
      });
      expect(goalOnly.status).toBe(200);
      onDisk = await readFile(pathOnDisk, "utf8");
      expect(onDisk).toContain("branch: feature/morph");
      expect(onDisk).toContain("goal: Updated goal");

      const dropped = await fetch(`${baseUrl}/api/tasks/checkout-morph`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal: "Updated goal", checkout: null }),
      });
      expect(dropped.status).toBe(200);
      onDisk = await readFile(pathOnDisk, "utf8");
      expect(onDisk).not.toMatch(/^checkout:/m);
    }));

  it("PUT /api/tasks rolls back when checkout conflicts with repository", () =>
    withTaskService(async ({ root, rootWire, baseUrl }) => {
      await writeFile(
        path.join(root, "tasks/repo-only.task.yaml"),
        ["id: repo-only", "goal: Clone", "repository: acme/api", "ref: main", ""].join("\n"),
      );
      const conflict = await fetch(
        `${baseUrl}/api/tasks/repo-only?project_root=${encodeURIComponent(rootWire)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            goal: "Clone",
            checkout: { branch: "feature/x" },
          }),
        },
      );
      expect(conflict.status).toBe(400);
      const onDisk = await readFile(path.join(root, "tasks/repo-only.task.yaml"), "utf8");
      expect(onDisk).not.toContain("branch:");
      expect(onDisk).toContain("repository: acme/api");
    }));

  it("POST and PUT /api/tasks round-trip input", () =>
    withTaskService(async ({ root, rootWire, baseUrl }) => {
      const created = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          directory: "tasks",
          id: "input-task",
          goal: "Ship it",
          input: { kind: "feature" },
        }),
      });
      expect(created.status).toBe(201);
      const onDisk = await readFile(path.join(workspaceCatalogPath(), "tasks/input-task.task.yaml"), "utf8");
      expect(onDisk).toContain("kind: feature");

      const updated = await fetch(`${baseUrl}/api/tasks/input-task`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal: "Ship it", input: null }),
      });
      expect(updated.status).toBe(200);
      const after = await readFile(path.join(workspaceCatalogPath(), "tasks/input-task.task.yaml"), "utf8");
      expect(after).not.toContain("kind:");
      await expect(access(path.join(root, "tasks/input-task.task.yaml"))).rejects.toThrow();
    }));

  it("POST /api/tasks rejects an invalid id", () =>
    withTaskService(async ({ root, baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ directory: "tasks", id: "Bad_Id", goal: "Ship it" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("id must be lowercase kebab-case");
      await expect(access(path.join(root, "tasks/Bad_Id.task.yaml"))).rejects.toThrow();
    }));

  it("PUT /api/tasks/:id changes the goal and keeps the rest of the file", () =>
    withTaskService(async ({ root, rootWire, baseUrl }) => {
      const res = await fetch(
        `${baseUrl}/api/tasks/my-task?project_root=${encodeURIComponent(rootWire)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            directory: "elsewhere",
            id: "other-id",
            goal: "A new goal",
          }),
        },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        task: { id: string; goal: string; context?: string; path: string; project_root: string };
      };
      expect(body.task).toMatchObject({
        id: "my-task",
        goal: "A new goal",
        context: "keep this",
        path: "tasks/my-task.task.yaml",
        project_root: rootWire,
      });
      const onDisk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
      expect(onDisk).toContain("# operator note");
      expect(onDisk).toContain("goal: A new goal");
      expect(onDisk).not.toContain("other-id");

      const detail = await fetch(
        `${baseUrl}/api/tasks/my-task?project_root=${encodeURIComponent(rootWire)}`,
      );
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as { task: { goal: string } };
      expect(detailBody.task.goal).toBe("A new goal");
    }));

  it("GET /api/tasks/:id returns 409 when task id is ambiguous", async () => {
    await withIsolatedHome(async () => {
      const { root, cleanup } = await initTempGitRepo();
      const { root: otherRoot, cleanup: cleanupOther } = await initTempGitRepo();
      const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-task-ambig-store-"));
      const ambigId = "ambig-shared-task";
      try {
        await seedCatalog(root);
        await seedCatalog(otherRoot);
        for (const repo of [root, otherRoot]) {
          await writeFile(
            path.join(repo, "tasks", `${ambigId}.task.yaml`),
            `id: ${ambigId}\ngoal: duplicated\n`,
          );
        }
        clearFindProjectRootCacheForTests();
        const store = createRunStore({ rootDir: storeRoot });
        await store.ensureProject(LOCAL_OWNER, root);
        await store.ensureProject(LOCAL_OWNER, otherRoot);
        const service = await startTestService(store, scriptedFakeAgent([]), root);
        try {
          const res = await fetch(`${service.baseUrl}/api/tasks/${ambigId}`);
          expect(res.status).toBe(409);
          const body = (await res.json()) as {
            code: string;
            project_roots: string[];
          };
          expect(body.code).toBe("ambiguous_task");
          expect(body.project_roots).toHaveLength(2);
        } finally {
          await service.stop();
        }
      } finally {
        clearFindProjectRootCacheForTests();
        await cleanup();
        await cleanupOther();
        await rm(storeRoot, { recursive: true, force: true });
      }
    });
  });

  it("POST /api/tasks/import rejects a bad repo", () =>
    withTaskService(async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/tasks/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: "not a repo", number: 1, directory: "tasks" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("repo must be a GitHub owner/repo");
    }));
});
