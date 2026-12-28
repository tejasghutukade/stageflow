import { describe, expect, it, vi } from "vitest";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import * as atomicWrite from "../src/config/atomicWrite.js";
import { createTrigger, parseCreateTriggerBody } from "../src/config/createTrigger.js";
import { getCatalogScanPaths } from "../src/config/browseCatalog.js";
import { loadTriggerOutcome } from "../src/config/loadTrigger.js";
import { catalogContextFromStageflow } from "../src/config/resolveCatalogContext.js";
import { resolveStageflowContext } from "../src/project/resolveStageflowContext.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { initTempGitRepo } from "./helpers/projectContext.js";

async function seedCatalog(root: string): Promise<void> {
  await mkdir(path.join(root, "pipelines"), { recursive: true });
  await mkdir(path.join(root, "tasks"), { recursive: true });
  await mkdir(path.join(root, "triggers"), { recursive: true });

  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n",
  );
  await writeFile(
    path.join(root, "pipelines", "hello.pipeline.yaml"),
    [
      "id: hello",
      "stages:",
      "  - id: clarify",
      "    system_prompt: Say hello.",
      "    io:",
      "      input:",
      "        schema:",
      "          type: object",
      "      output:",
      "        schema:",
      "          type: object",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "tasks", "my-task.task.yaml"),
    "id: my-task\ngoal: Say hello\n",
  );
}

const BASE_BODY = {
  directory: "triggers",
  id: "ok",
  pipeline: "hello",
  task: "my-task",
  kind: "manual",
};

describe("parseCreateTriggerBody", () => {
  it.each([
    { name: "a valid manual body", body: { ...BASE_BODY, id: "nightly-hello" } },
    {
      name: "a manual body with task omitted",
      body: { directory: "triggers", id: "dynamic-hello", pipeline: "hello", kind: "manual" },
    },
    {
      name: "schedule.cron with timezone",
      body: {
        ...BASE_BODY,
        kind: "schedule",
        schedule: { cron: "0 2 * * *", timezone: "UTC" },
      },
    },
    {
      name: "event.source with match",
      body: {
        ...BASE_BODY,
        kind: "event",
        event: { source: "github", match: { type: "issue" } },
      },
    },
    {
      name: "event.config alongside match",
      body: {
        ...BASE_BODY,
        kind: "event",
        event: {
          source: "webhook",
          match: { action: "opened" },
          config: { secretRef: "WEBHOOK_SECRET", header: "x-signature" },
        },
      },
    },
    { name: "a boolean enabled", body: { ...BASE_BODY, enabled: false } },
  ])("passes through $name unchanged", ({ body }) => {
    expect(parseCreateTriggerBody(body)).toEqual(body);
  });

  it.each([
    {
      name: "a non-object body",
      body: null,
      error: "Request body must be an object",
    },
    {
      name: "a bad id format",
      body: { ...BASE_BODY, id: "Bad_Id" },
      error: "id must be lowercase kebab-case",
    },
    {
      name: "an unknown kind",
      body: { ...BASE_BODY, kind: "cron" },
      error: "kind must be one of: manual, schedule, event",
    },
    {
      name: "kind=schedule without schedule.cron",
      body: { ...BASE_BODY, kind: "schedule" },
      error: "schedule.cron is required for kind=schedule",
    },
    {
      name: "kind=event without event.source",
      body: { ...BASE_BODY, kind: "event" },
      error: "event.source is required for kind=event",
    },
    {
      name: "a non-object event.config",
      body: { ...BASE_BODY, kind: "event", event: { source: "webhook", config: "nope" } },
      error: "event.config must be an object",
    },
    {
      name: "a non-boolean enabled",
      body: { ...BASE_BODY, enabled: "yes" },
      error: "enabled must be a boolean",
    },
    {
      name: "github.* without match.action",
      body: {
        ...BASE_BODY,
        kind: "event",
        event: { source: "github.pull_request", config: { repo: "acme/app" } },
      },
      error:
        "event.match.action is required for github.* sources (one of: opened, synchronize, updated, merged, closed)",
    },
    {
      name: "github.* with an invalid match.action",
      body: {
        ...BASE_BODY,
        kind: "event",
        event: {
          source: "github.pull_request",
          match: { action: "reopened" },
          config: { repo: "acme/app" },
        },
      },
      error:
        'event.match.action must be one of: opened, synchronize, updated, merged, closed (got "reopened")',
    },
  ])("rejects $name", ({ body, error }) => {
    expect(parseCreateTriggerBody(body)).toEqual({ ok: false, status: 400, error });
  });

  it("accepts github.* when match.action is a known value", () => {
    const body = {
      ...BASE_BODY,
      kind: "event" as const,
      event: {
        source: "github.pull_request",
        match: { action: "synchronize" },
        config: { repo: "acme/app" },
      },
    };
    expect(parseCreateTriggerBody(body)).toEqual(body);
  });
});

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

describe("createTrigger", () => {
  it("creates a manual trigger file that round-trips, defaulting enabled to true", () =>
    withCatalog(async (root) => {
      const created = await createTrigger(root, {
        directory: "triggers",
        id: "manual-new",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });

      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.trigger).toMatchObject({
        id: "manual-new",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
        enabled: true,
        definition_ref: "triggers/manual-new.trigger.yaml",
        project_root: await realpath(root),
      });

      const filePath = path.join(root, "triggers", "manual-new.trigger.yaml");
      const yaml = await readFile(filePath, "utf8");
      expect(yaml).toContain("id: manual-new");
      expect(yaml).toContain("enabled: true");

      const reloaded = await loadTriggerOutcome(filePath);
      expect(reloaded.ok && reloaded.value).toEqual({
        id: "manual-new",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
        enabled: true,
      });
    }));

  it("succeeds with a catalog warning when stageflow.yaml is missing", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await mkdir(path.join(root, "triggers"), { recursive: true });
      await writeFile(
        path.join(root, "pipelines", "hello.pipeline.yaml"),
        [
          "id: hello",
          "stages:",
          "  - id: clarify",
          "    system_prompt: Say hello.",
          "    io:",
          "      input:",
          "        schema:",
          "          type: object",
          "      output:",
          "        schema:",
          "          type: object",
          "",
        ].join("\n"),
      );
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
      clearFindProjectRootCacheForTests();

      const created = await createTrigger(root, {
        directory: "triggers",
        id: "no-manifest",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.warnings?.[0]?.code).toBe("trigger.outside_trigger_root");
      expect(created.warnings?.[0]?.message).toContain("No stageflow.yaml found");
      await expect(readFile(path.join(root, "stageflow.yaml"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });

      const ctx = catalogContextFromStageflow(await resolveStageflowContext(root));
      const scanPaths = await getCatalogScanPaths(ctx);
      expect(scanPaths?.triggerPaths ?? []).toHaveLength(0);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("creates a schedule trigger honoring an explicit enabled: false", () =>
    withCatalog(async (root) => {
      const created = await createTrigger(root, {
        directory: "triggers",
        id: "nightly",
        pipeline: "hello",
        task: "my-task",
        kind: "schedule",
        schedule: { cron: "0 2 * * *", timezone: "UTC" },
        enabled: false,
      });

      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.trigger).toMatchObject({
        id: "nightly",
        kind: "schedule",
        schedule: { cron: "0 2 * * *", timezone: "UTC" },
        enabled: false,
      });
      const reloaded = await loadTriggerOutcome(
        path.join(root, "triggers", "nightly.trigger.yaml"),
      );
      expect(reloaded.ok && reloaded.value.enabled).toBe(false);
    }));

  it("creates a dynamic-mode trigger with task omitted, writing no task key", () =>
    withCatalog(async (root) => {
      const created = await createTrigger(root, {
        directory: "triggers",
        id: "dynamic-hello",
        pipeline: "hello",
        kind: "manual",
      });

      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.trigger).toMatchObject({
        id: "dynamic-hello",
        pipeline: "hello",
        kind: "manual",
        enabled: true,
        definition_ref: "triggers/dynamic-hello.trigger.yaml",
        project_root: await realpath(root),
      });

      const filePath = path.join(root, "triggers", "dynamic-hello.trigger.yaml");
      expect(await readFile(filePath, "utf8")).not.toContain("task:");

      const reloaded = await loadTriggerOutcome(filePath);
      expect(reloaded.ok && reloaded.value).toEqual({
        id: "dynamic-hello",
        pipeline: "hello",
        kind: "manual",
        enabled: true,
      });
    }));

  it.each([
    {
      id: "on-webhook",
      event: {
        source: "webhook",
        config: { secretRef: "WEBHOOK_SECRET", header: "x-signature" },
      },
    },
    {
      id: "on-email",
      event: {
        source: "email.message",
        config: {
          host: "imap.example.com",
          port: 993,
          user: "notifications@example.com",
          secretRef: "EMAIL_PASSWORD",
        },
      },
    },
  ])("creates an event trigger ($event.source) whose config round-trips through YAML", ({ id, event }) =>
    withCatalog(async (root) => {
      const created = await createTrigger(root, {
        directory: "triggers",
        id,
        pipeline: "hello",
        kind: "event",
        event,
      });

      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.trigger).toMatchObject({ id, kind: "event", event });

      const reloaded = await loadTriggerOutcome(path.join(root, "triggers", `${id}.trigger.yaml`));
      expect(reloaded.ok && reloaded.value.event).toMatchObject(event);
    }));

  it.each([
    {
      name: "a bad id format",
      body: { id: "Bad_Id" },
      status: 400,
      error: "id must be lowercase kebab-case",
    },
    {
      name: "a directory outside the project root",
      body: { directory: "../outside", id: "manual-outside" },
      status: 400,
      error: "directory must be inside the project root",
    },
    {
      name: "a dangling pipeline ref",
      body: { id: "manual-bad-pipeline", pipeline: "does-not-exist" },
      status: 422,
      error: 'Trigger references unknown pipeline "does-not-exist"',
    },
    {
      name: "a dangling task ref",
      body: { id: "manual-bad-task", task: "also-missing" },
      status: 422,
      error: 'Trigger references unknown task "also-missing"',
    },
  ])("returns $status for $name", ({ body, status, error }) =>
    withCatalog(async (root) => {
      const result = await createTrigger(root, { ...BASE_BODY, ...body });
      expect(result).toEqual({ ok: false, status, error });
    }));

  it("returns 422 for an invalid cron expression on a schedule-kind trigger", () =>
    withCatalog(async (root) => {
      const result = await createTrigger(root, {
        ...BASE_BODY,
        id: "bad-cron",
        kind: "schedule",
        schedule: { cron: "not a cron expression" },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(422);
      expect(result.error).toContain("Invalid schedule.cron");
    }));

  it("returns 409 when the id collides with an existing trigger", () =>
    withCatalog(async (root) => {
      await writeFile(
        path.join(root, "triggers", "manual-hello-world.trigger.yaml"),
        "id: manual-hello-world\npipeline: hello\ntask: my-task\nkind: manual\nenabled: true\n",
      );
      const result = await createTrigger(root, { ...BASE_BODY, id: "manual-hello-world" });
      expect(result).toEqual({
        ok: false,
        status: 409,
        error: "Trigger id already exists (triggers/manual-hello-world.trigger.yaml)",
      });
    }));

  it("returns 422 when directory resolves to the project root via a parent segment", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await writeFile(
        path.join(root, "stageflow.yaml"),
        "version: 1\ncatalog:\n  pipelines:\n    - .\n  tasks:\n    - .\n",
      );
      await writeFile(
        path.join(root, "pipelines", "hello.pipeline.yaml"),
        [
          "id: hello",
          "stages:",
          "  - id: clarify",
          "    system_prompt: Say hello.",
          "    io:",
          "      input:",
          "        schema:",
          "          type: object",
          "      output:",
          "        schema:",
          "          type: object",
          "",
        ].join("\n"),
      );
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
      clearFindProjectRootCacheForTests();

      const result = await createTrigger(root, {
        directory: "triggers/..",
        id: "parent-escape",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(422);
      expect(result.error).toContain("project root");
      await expect(readFile(path.join(root, "parent-escape.trigger.yaml"))).rejects.toThrow();
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("returns 422 for directory . when catalog.triggers does not cover the project root", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await writeFile(
        path.join(root, "stageflow.yaml"),
        "version: 1\ncatalog:\n  pipelines:\n    - .\n  tasks:\n    - .\n",
      );
      await writeFile(
        path.join(root, "pipelines", "hello.pipeline.yaml"),
        [
          "id: hello",
          "stages:",
          "  - id: clarify",
          "    system_prompt: Say hello.",
          "    io:",
          "      input:",
          "        schema:",
          "          type: object",
          "      output:",
          "        schema:",
          "          type: object",
          "",
        ].join("\n"),
      );
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
      clearFindProjectRootCacheForTests();

      const result = await createTrigger(root, {
        directory: ".",
        id: "dot-fail",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });
      expect(result).toEqual({
        ok: false,
        status: 422,
        error: 'directory cannot be the project root (.); choose a subfolder such as "triggers"',
      });
      await expect(readFile(path.join(root, "dot-fail.trigger.yaml"))).rejects.toThrow();
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("returns ok with a warning when the manifest cannot be updated after the trigger file is written", async () => {
    const { root, cleanup } = await initTempGitRepo();
    const manifestSpy = vi
      .spyOn(atomicWrite, "writeFileAtomic")
      .mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    try {
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await mkdir(path.join(root, "e2e"), { recursive: true });
      await writeFile(
        path.join(root, "stageflow.yaml"),
        "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n",
      );
      await writeFile(
        path.join(root, "pipelines", "hello.pipeline.yaml"),
        [
          "id: hello",
          "stages:",
          "  - id: clarify",
          "    system_prompt: Say hello.",
          "    io:",
          "      input:",
          "        schema:",
          "          type: object",
          "      output:",
          "        schema:",
          "          type: object",
          "",
        ].join("\n"),
      );
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
      clearFindProjectRootCacheForTests();

      const result = await createTrigger(root, {
        directory: "e2e",
        id: "warn-me",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.warnings?.[0]?.code).toBe("trigger.outside_trigger_root");
      expect(await readFile(path.join(root, "e2e", "warn-me.trigger.yaml"), "utf8")).toContain(
        "id: warn-me",
      );
    } finally {
      manifestSpy.mockRestore();
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("registers an outside-root directory when catalog.triggers is missing", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await writeFile(
        path.join(root, "stageflow.yaml"),
        "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n",
      );
      await writeFile(
        path.join(root, "pipelines", "hello.pipeline.yaml"),
        [
          "id: hello",
          "stages:",
          "  - id: clarify",
          "    system_prompt: Say hello.",
          "    io:",
          "      input:",
          "        schema:",
          "          type: object",
          "      output:",
          "        schema:",
          "          type: object",
          "",
        ].join("\n"),
      );
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
      clearFindProjectRootCacheForTests();

      const created = await createTrigger(root, {
        directory: "e2e",
        id: "outside-root",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });
      expect(created.ok).toBe(true);

      const ctx = catalogContextFromStageflow(await resolveStageflowContext(root));
      const scanPaths = await getCatalogScanPaths(ctx);
      expect(scanPaths?.triggerPaths.some((p) => p.endsWith("e2e/outside-root.trigger.yaml"))).toBe(
        true,
      );
      const manifest = await readFile(path.join(root, "stageflow.yaml"), "utf8");
      expect(manifest).toMatch(/triggers:\s*\n\s*- e2e/);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("returns 409 for a duplicate id outside trigger roots without overwriting", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await mkdir(path.join(root, "pipelines"), { recursive: true });
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await mkdir(path.join(root, "e2e"), { recursive: true });
      await writeFile(
        path.join(root, "stageflow.yaml"),
        "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n",
      );
      await writeFile(
        path.join(root, "pipelines", "hello.pipeline.yaml"),
        [
          "id: hello",
          "stages:",
          "  - id: clarify",
          "    system_prompt: Say hello.",
          "    io:",
          "      input:",
          "        schema:",
          "          type: object",
          "      output:",
          "        schema:",
          "          type: object",
          "",
        ].join("\n"),
      );
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: Say hello\n");
      await writeFile(
        path.join(root, "e2e", "dup.trigger.yaml"),
        "id: dup\npipeline: hello\ntask: my-task\nkind: manual\nenabled: true\n",
      );
      clearFindProjectRootCacheForTests();

      const result = await createTrigger(root, {
        directory: "e2e",
        id: "dup",
        pipeline: "hello",
        task: "my-task",
        kind: "manual",
      });
      expect(result).toEqual({
        ok: false,
        status: 409,
        error: "Trigger id already exists (e2e/dup.trigger.yaml)",
      });
      expect(await readFile(path.join(root, "e2e", "dup.trigger.yaml"), "utf8")).toContain(
        "enabled: true",
      );
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});
