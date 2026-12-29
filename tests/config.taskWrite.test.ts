import { describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRunStore } from "../src/runstore/createStore.js";
import { createTask, parseCreateTaskBody } from "../src/config/createTask.js";
import {
  importTaskFromIssue,
  parseImportTaskBody,
  type IssueFetch,
} from "../src/config/importTask.js";
import { parseUpdateTaskBody, updateTask } from "../src/config/updateTask.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { withEnv } from "./helpers/withEnv.js";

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

async function withCatalog(fn: (root: string) => Promise<void>): Promise<void> {
  const { root, cleanup } = await initTempGitRepo();
  try {
    await seedCatalog(root);
    clearFindProjectRootCacheForTests();
    await fn(root);
  } finally {
    clearFindProjectRootCacheForTests();
    await cleanup();
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("parseCreateTaskBody", () => {
  it("rejects an id that is not lowercase kebab-case", () => {
    expect(
      parseCreateTaskBody({ directory: "tasks", id: "Bad_Id", goal: "Ship it" }),
    ).toEqual({ ok: false, status: 400, error: "id must be lowercase kebab-case" });
  });

  it("accepts input as a plain object", () => {
    expect(
      parseCreateTaskBody({
        directory: "tasks",
        id: "with-input",
        goal: "Ship it",
        input: { kind: "feature" },
      }),
    ).toMatchObject({ directory: "tasks", id: "with-input", input: { kind: "feature" } });
  });

  it("rejects non-object input", () => {
    expect(
      parseCreateTaskBody({ directory: "tasks", id: "x", goal: "g", input: "nope" }),
    ).toEqual({ ok: false, status: 400, error: "input must be an object" });
  });

  it("accepts object checkout, run_branch_template and git_identity", () => {
    expect(
      parseCreateTaskBody({
        directory: "tasks",
        id: "bound-task",
        goal: "Ship it",
        checkout: { branch: "feature/x", base: "main" },
        run_branch_template: "stageflow/run-<runId>",
        git_identity: { name: "Bot", email: "bot@example.com" },
      }),
    ).toMatchObject({
      checkout: { branch: "feature/x", base: "main" },
      run_branch_template: "stageflow/run-<runId>",
      git_identity: { name: "Bot", email: "bot@example.com" },
    });
  });

  it("rejects invalid checkout and git_identity shapes", () => {
    expect(
      parseCreateTaskBody({
        directory: "tasks",
        id: "x",
        goal: "g",
        checkout: { branch: 1 },
      }),
    ).toEqual({ ok: false, status: 400, error: "checkout.branch must be a string" });
    expect(
      parseCreateTaskBody({
        directory: "tasks",
        id: "x",
        goal: "g",
        git_identity: "nope",
      }),
    ).toEqual({ ok: false, status: 400, error: "git_identity must be an object" });
    expect(
      parseCreateTaskBody({
        directory: "tasks",
        id: "x",
        goal: "g",
        git_identity: {},
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: "git_identity must include name and/or email",
    });
    expect(
      parseCreateTaskBody({
        directory: "tasks",
        id: "x",
        goal: "g",
        checkout: { branch: "x", extra: 1 },
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: "checkout has unrecognized key: extra",
    });
  });
});

describe("parseImportTaskBody", () => {
  it("rejects a bad repo without calling the network", () => {
    expect(
      parseImportTaskBody({ repo: "not a repo", number: 12, directory: "tasks" }),
    ).toEqual({ ok: false, status: 400, error: "repo must be a GitHub owner/repo" });
    expect(
      parseImportTaskBody({ repo: "https://github.com/acme/api", number: 12, directory: "tasks" }),
    ).toEqual({ ok: false, status: 400, error: "repo must be a GitHub owner/repo" });
  });
});

describe("createTask", () => {
  it("writes a task file and removes it when the loader rejects the binding", () =>
    withCatalog(async (root) => {
      const created = await createTask(root, {
        directory: "tasks",
        id: "fresh-task",
        goal: "Ship it",
        context: "notes",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.task).toMatchObject({
        id: "fresh-task",
        goal: "Ship it",
        context: "notes",
        path: "tasks/fresh-task.task.yaml",
      });
      const onDisk = await readFile(path.join(root, "tasks/fresh-task.task.yaml"), "utf8");
      expect(onDisk).toContain("id: fresh-task");
      expect(onDisk).toContain("goal: Ship it");

      const withInput = await createTask(root, {
        directory: "tasks",
        id: "task-input",
        goal: "Ship it",
        input: { kind: "feature" },
      });
      expect(withInput.ok).toBe(true);
      if (!withInput.ok) return;
      const inputDisk = await readFile(path.join(root, "tasks/task-input.task.yaml"), "utf8");
      expect(inputDisk).toContain("kind: feature");

      const invalid = await createTask(root, {
        directory: "tasks",
        id: "bound-both",
        goal: "Ship it",
        checkout: "/tmp/checkout",
        repository: "acme/api",
        ref: "main",
      });
      expect(invalid).toMatchObject({ ok: false, status: 400 });
      if (invalid.ok) return;
      expect(invalid.error).toMatch(/both repository and checkout/);
      await expect(access(path.join(root, "tasks/bound-both.task.yaml"))).rejects.toThrow();

      const withFields = await createTask(root, {
        directory: "tasks",
        id: "repo-branch-task",
        goal: "Ship it",
        repository: "acme/api",
        ref: "main",
        run_branch_template: "stageflow/run-<runId>",
        git_identity: { name: "Bot", email: "bot@example.com" },
      });
      expect(withFields.ok).toBe(true);
      if (!withFields.ok) return;
      const fieldsDisk = await readFile(path.join(root, "tasks/repo-branch-task.task.yaml"), "utf8");
      expect(fieldsDisk).toContain("run_branch_template:");
      expect(fieldsDisk).toContain("git_identity:");

      const objectCheckout = await createTask(root, {
        directory: "tasks",
        id: "worktree-task",
        goal: "Ship it",
        checkout: { branch: "feature/task" },
      });
      expect(objectCheckout.ok).toBe(true);
      if (!objectCheckout.ok) return;
      const checkoutDisk = await readFile(path.join(root, "tasks/worktree-task.task.yaml"), "utf8");
      expect(checkoutDisk).toContain("branch: feature/task");

      const conflict = await createTask(root, {
        directory: "tasks",
        id: "bound-object",
        goal: "Ship it",
        checkout: { branch: "feature/x" },
        repository: "acme/api",
        ref: "main",
      });
      expect(conflict).toMatchObject({ ok: false, status: 400 });
      await expect(access(path.join(root, "tasks/bound-object.task.yaml"))).rejects.toThrow();
    }));
});

describe("parseUpdateTaskBody", () => {
  it("accepts input updates and null to delete", () => {
    expect(parseUpdateTaskBody({ goal: "g", input: { kind: "bug" } })).toMatchObject({
      goal: "g",
      input: { kind: "bug" },
    });
    expect(parseUpdateTaskBody({ goal: "g", input: null })).toMatchObject({
      goal: "g",
      input: null,
    });
  });

  it("accepts extended task fields and null to drop them", () => {
    expect(
      parseUpdateTaskBody({
        goal: "g",
        checkout: { branch: "feature/x" },
        run_branch_template: "stageflow/run-<runId>",
        git_identity: { name: "Bot" },
      }),
    ).toMatchObject({
      checkout: { branch: "feature/x" },
      run_branch_template: "stageflow/run-<runId>",
      git_identity: { name: "Bot" },
    });
    expect(
      parseUpdateTaskBody({
        goal: "g",
        checkout: null,
        run_branch_template: null,
        git_identity: null,
      }),
    ).toMatchObject({
      checkout: null,
      run_branch_template: null,
      git_identity: null,
    });
  });
});

describe("updateTask", () => {
  it("writes input on update", () =>
    withCatalog(async (root) => {
      const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-update-task-input-store-"));
      try {
        const store = createRunStore({ rootDir: storeRoot });
        await store.ensureProject(LOCAL_OWNER, root);
        const rootWire = await realpath(root);
        const updated = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "Say hello",
            optional: {},
            input: { score: 1 },
          },
          projectRootFilter: rootWire,
        });
        expect(updated.ok).toBe(true);
        if (!updated.ok) return;
        const onDisk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(onDisk).toContain("score: 1");
      } finally {
        await rm(storeRoot, { recursive: true, force: true });
      }
    }));

  it("changes goal, keeps comments, and restores the file when the binding is invalid", () =>
    withCatalog(async (root) => {
      const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-update-task-store-"));
      try {
        const store = createRunStore({ rootDir: storeRoot });
        await store.ensureProject(LOCAL_OWNER, root);
        const rootWire = await realpath(root);
        const updated = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "A new goal",
            optional: {},
          },
          projectRootFilter: rootWire,
        });
        expect(updated.ok).toBe(true);
        if (!updated.ok) return;
        expect(updated.task.goal).toBe("A new goal");
        expect(updated.task.context).toBe("keep this");
        expect(updated.task.id).toBe("my-task");
        const onDisk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(onDisk).toContain("# operator note");
        expect(onDisk).toContain("goal: A new goal");

        const invalid = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "A new goal",
            optional: { repository: "acme/api", ref: "main" },
            checkout: "local",
          },
          projectRootFilter: rootWire,
        });
        expect(invalid).toMatchObject({ ok: false, status: 400 });
        const restored = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(restored).toContain("# operator note");
        expect(restored).not.toContain("repository:");

        const seeded = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "A new goal",
            optional: {},
            run_branch_template: "stageflow/run-<runId>",
            git_identity: { name: "Bot", email: "bot@example.com" },
          },
          projectRootFilter: rootWire,
        });
        expect(seeded.ok).toBe(true);
        if (!seeded.ok) return;
        let disk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(disk).toContain("run_branch_template:");
        expect(disk).toContain("git_identity:");

        const dropped = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "A new goal",
            optional: {},
            run_branch_template: null,
            git_identity: null,
          },
          projectRootFilter: rootWire,
        });
        expect(dropped.ok).toBe(true);
        disk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(disk).not.toContain("run_branch_template:");
        expect(disk).not.toContain("git_identity:");

        await writeFile(
          path.join(root, "tasks/my-task.task.yaml"),
          ["id: my-task", "goal: Say hello", "checkout: local-path", ""].join("\n"),
        );
        const toObject = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "Say hello",
            optional: {},
            checkout: { branch: "feature/switched" },
          },
          projectRootFilter: rootWire,
        });
        expect(toObject.ok).toBe(true);
        disk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(disk).toContain("branch: feature/switched");
        expect(disk).not.toContain("local-path");

        const toString = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "Say hello",
            optional: {},
            checkout: "another-path",
          },
          projectRootFilter: rootWire,
        });
        expect(toString.ok).toBe(true);
        disk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(disk).toContain("checkout: another-path");
        expect(disk).not.toContain("branch:");

        const dropCheckout = await updateTask({
          store,
          taskId: "my-task",
          input: {
            goal: "Say hello",
            optional: {},
            checkout: null,
          },
          projectRootFilter: rootWire,
        });
        expect(dropCheckout.ok).toBe(true);
        disk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(disk).not.toMatch(/^checkout:/m);

        await writeFile(
          path.join(root, "tasks/my-task.task.yaml"),
          ["id: my-task", "goal: Say hello", "checkout:", "  branch: kept", ""].join("\n"),
        );
        const omitCheckout = await updateTask({
          store,
          taskId: "my-task",
          input: { goal: "A new goal", optional: {} },
          projectRootFilter: rootWire,
        });
        expect(omitCheckout.ok).toBe(true);
        disk = await readFile(path.join(root, "tasks/my-task.task.yaml"), "utf8");
        expect(disk).toContain("branch: kept");
        expect(disk).toContain("goal: A new goal");

        await writeFile(
          path.join(root, "tasks/repo-task.task.yaml"),
          ["id: repo-task", "goal: Clone", "repository: acme/api", "ref: main", ""].join("\n"),
        );
        await store.ensureProject(LOCAL_OWNER, root);
        const conflict = await updateTask({
          store,
          taskId: "repo-task",
          input: {
            goal: "Clone",
            optional: {},
            checkout: { branch: "feature/x" },
          },
          projectRootFilter: rootWire,
        });
        expect(conflict).toMatchObject({ ok: false, status: 400 });
        const repoDisk = await readFile(path.join(root, "tasks/repo-task.task.yaml"), "utf8");
        expect(repoDisk).not.toContain("branch:");
        expect(repoDisk).toContain("repository: acme/api");
      } finally {
        await rm(storeRoot, { recursive: true, force: true });
      }
    }));
});

describe("importTaskFromIssue", () => {
  it("does not call fetch for a bad repo or a directory outside the project", async () => {
    const fetchImpl = vi.fn<IssueFetch>();
    const badRepo = await importTaskFromIssue(
      "/tmp/stageflow-task-import",
      { repo: "not a repo", number: 1, directory: "tasks" },
      fetchImpl,
    );
    expect(badRepo).toEqual({
      ok: false,
      status: 400,
      error: "repo must be a GitHub owner/repo",
    });
    const escaped = await importTaskFromIssue(
      "/tmp/stageflow-task-import",
      { repo: "acme/api", number: 1, directory: "../outside" },
      fetchImpl,
    );
    expect(escaped).toMatchObject({
      ok: false,
      status: 400,
      error: "directory must be inside the project root",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("writes a task from a GitHub issue and suffixes the id on collision", () =>
    withCatalog(async (root) => {
      await createTask(root, {
        directory: "tasks",
        id: "fix-login",
        goal: "Existing",
      });
      const fetchImpl = vi.fn<IssueFetch>(async (url, init) => {
        expect(url).toBe("https://api.github.com/repos/acme/api/issues/12");
        expect(init.headers.Accept).toBe("application/vnd.github+json");
        expect(init.headers["User-Agent"]).toBe("stageflow");
        expect(init.headers.Authorization).toBeUndefined();
        return jsonResponse(200, {
          title: "Fix login",
          body: "Line one\nLine two",
        });
      });
      const imported = await withEnv({ GITHUB_TOKEN: undefined }, () =>
        importTaskFromIssue(
          root,
          { repo: "acme/api", number: 12, directory: "tasks" },
          fetchImpl,
        ),
      );
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;
      expect(imported.task).toMatchObject({
        id: "fix-login-2",
        goal: "Fix login",
        context: "Line one\nLine two",
        path: "tasks/fix-login-2.task.yaml",
      });
      expect(imported.task.constraints).toBeUndefined();
      const onDisk = await readFile(path.join(root, imported.task.path), "utf8");
      expect(onDisk).not.toMatch(/^constraints:/m);
    }));

  it("maps a GitHub 404 and sends the token only as a bearer header", () =>
    withCatalog(async (root) => {
      const fetchImpl = vi.fn<IssueFetch>(async () => jsonResponse(404, { message: "Not Found" }));
      const missing = await withEnv({ GITHUB_TOKEN: "secret-token" }, () =>
        importTaskFromIssue(root, { repo: "acme/api", number: 9, directory: "tasks" }, fetchImpl),
      );
      expect(missing).toEqual({
        ok: false,
        status: 404,
        error: "GitHub issue not found: acme/api#9",
      });
      expect(missing.ok ? "" : missing.error).not.toContain("secret-token");
      expect(fetchImpl.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer secret-token");
      await expect(access(path.join(root, "tasks/issue-9.task.yaml"))).rejects.toThrow();
    }));

  it("falls back when the title does not slug to a task id", () =>
    withCatalog(async (root) => {
      const fetchImpl = vi.fn<IssueFetch>(async () =>
        jsonResponse(200, { title: "!!!", body: null }),
      );
      const imported = await importTaskFromIssue(
        root,
        { repo: "acme/api", number: 4, directory: "tasks" },
        fetchImpl,
      );
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;
      expect(imported.task.id).toBe("issue-4");
      expect(imported.task.context).toBeUndefined();
    }));
});
