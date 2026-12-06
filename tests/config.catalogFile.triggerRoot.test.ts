import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeCatalogFile } from "../src/config/catalogFile.js";

const TRIGGER = "id: t1\npipeline: p\nkind: manual\nenabled: true\n";

async function project(manifest: string | undefined) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "sf-trigger-root-")));
  for (const sub of ["triggers", "pipelines", "tasks", "other"]) await mkdir(path.join(dir, sub), { recursive: true });
  if (manifest !== undefined) await writeFile(path.join(dir, "stageflow.yaml"), manifest);
  return dir;
}

describe("writing a trigger file", () => {
  it("warns when no trigger root is configured and keeps the write", async () => {
    const dir = await project("version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
    const result = await writeCatalogFile({
      projectRoot: dir,
      roots: [{ project_root: dir, path: dir, kind: "registered", read_only: false }],
      inputPath: "triggers/t1.trigger.yaml",
      content: TRIGGER,
      create: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toMatchObject({
      severity: "warning",
      code: "trigger.outside_trigger_root",
      path: "triggers/t1.trigger.yaml",
    });
  });

  it("adds no warning when the file is under catalog.triggers", async () => {
    const dir = await project("version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n  triggers: [triggers]\n");
    const result = await writeCatalogFile({
      projectRoot: dir,
      roots: [{ project_root: dir, path: dir, kind: "registered", read_only: false }],
      inputPath: "triggers/t1.trigger.yaml",
      content: TRIGGER,
      create: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toBeUndefined();
  });

  it("warns when the manifest lists a different trigger folder", async () => {
    const dir = await project("version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n  triggers: [other]\n");
    const result = await writeCatalogFile({
      projectRoot: dir,
      roots: [{ project_root: dir, path: dir, kind: "registered", read_only: false }],
      inputPath: "triggers/t1.trigger.yaml",
      content: TRIGGER,
      create: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings?.[0]?.code).toBe("trigger.outside_trigger_root");
  });
});
