import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CatalogSourceError,
  catalogPath,
  resolveCatalogPath,
  type CatalogPath,
} from "../src/config/catalogSource.js";
import { createFileCatalogSource } from "../src/config/fileCatalogSource.js";
import { createMemoryCatalogSource } from "../src/config/memoryCatalogSource.js";
import { loadPipelineFromSourceOutcome, loadPipelineOutcome } from "../src/config/loadPipeline.js";
import { loadStageFromSourceOutcome } from "../src/config/loadStage.js";
import { loadStageflowManifestFromSourceOutcome } from "../src/config/loadStageflowManifest.js";
import { loadTaskFromSourceOutcome, loadTaskOutcome } from "../src/config/loadTask.js";

const fixturesRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const STAGE_YAML =
  "id: only\nsystem_prompt: do the thing\nmodel: anthropic/claude-sonnet-4-5\nio:\n  input:\n    schema:\n      type: object\n  output:\n    schema:\n      type: object\n";
const TEXT_FILE = /\.(ya?ml|js|json|md|txt)$/;

async function readFolder(root: string, relative = ""): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const name of await readdir(path.join(root, relative))) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const child = relative === "" ? name : `${relative}/${name}`;
    const info = await stat(path.join(root, child));
    if (info.isDirectory()) Object.assign(files, await readFolder(root, child));
    else if (TEXT_FILE.test(name)) files[child] = await readFile(path.join(root, child), "utf8");
  }
  return files;
}

function failureCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof CatalogSourceError ? err.code : "other";
  }
  return undefined;
}

describe("catalogPath", () => {
  it("accepts project-relative POSIX paths", () => {
    expect(catalogPath("a/b.yaml")).toBe("a/b.yaml");
    expect(catalogPath(".")).toBe(".");
    expect(catalogPath("a/b/../c")).toBe("a/c");
  });

  it("rejects leading slash, backslash, empty segments and climbing above the root", () => {
    for (const raw of ["", "/a", "a\\b", "a//b", "a/", "../a", "a/../../b"]) {
      expect(failureCode(() => catalogPath(raw)), raw).toBe("CATALOG_PATH_INVALID");
    }
  });
});

describe("resolveCatalogPath", () => {
  const from = catalogPath("pipelines/x/main.pipeline.yaml");

  it("resolves relative to the directory of the file", () => {
    expect(resolveCatalogPath(from, "./stage.yaml")).toBe("pipelines/x/stage.yaml");
    expect(resolveCatalogPath(from, "stage.yaml")).toBe("pipelines/x/stage.yaml");
    expect(resolveCatalogPath(from, "../stages/a.yaml")).toBe("pipelines/stages/a.yaml");
    expect(resolveCatalogPath(from, "../../top.yaml")).toBe("top.yaml");
    expect(resolveCatalogPath(catalogPath("root.yaml"), "a/b/../c.yaml")).toBe("a/c.yaml");
  });

  it("throws when the result would sit above the root", () => {
    expect(failureCode(() => resolveCatalogPath(from, "../../../x.yaml"))).toBe("CATALOG_PATH_OUTSIDE_ROOT");
    expect(failureCode(() => resolveCatalogPath(catalogPath("root.yaml"), "../x.yaml"))).toBe(
      "CATALOG_PATH_OUTSIDE_ROOT",
    );
  });

  it("rejects backslashes, empty segments and a leading slash", () => {
    for (const raw of ["a\\b.yaml", "a//b.yaml", "/abs.yaml", ""]) {
      expect(failureCode(() => resolveCatalogPath(from, raw)), raw).toBe("CATALOG_PATH_INVALID");
    }
  });
});

describe("memory catalog source", () => {
  const source = createMemoryCatalogSource({
    "b.yaml": "b",
    "a/z.yaml": "z",
    "a/y.yaml": "y",
    "a/deep/leaf.yaml": "leaf",
  });

  it("reads files and reports a missing one as CATALOG_NOT_FOUND", async () => {
    expect(await source.readText(catalogPath("a/z.yaml"))).toBe("z");
    await expect(source.readText(catalogPath("nope.yaml"))).rejects.toMatchObject({
      code: "CATALOG_NOT_FOUND",
    });
  });

  it("implies directories from keys", async () => {
    expect(await source.exists(catalogPath("a"))).toBe(true);
    expect(await source.exists(catalogPath("a/deep"))).toBe(true);
    expect(await source.exists(catalogPath("."))).toBe(true);
    expect(await source.exists(catalogPath("a/missing"))).toBe(false);
  });

  it("lists direct children sorted by name", async () => {
    expect(await source.list(catalogPath("."))).toEqual([
      { name: "a", kind: "dir" },
      { name: "b.yaml", kind: "file" },
    ]);
    expect(await source.list(catalogPath("a"))).toEqual([
      { name: "deep", kind: "dir" },
      { name: "y.yaml", kind: "file" },
      { name: "z.yaml", kind: "file" },
    ]);
  });

  it("throws CATALOG_NOT_FOUND for a missing directory", async () => {
    await expect(source.list(catalogPath("missing"))).rejects.toMatchObject({ code: "CATALOG_NOT_FOUND" });
  });
});

describe("file catalog source", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function project(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-catalog-source-"));
    dirs.push(dir);
    return dir;
  }

  it("reads, lists and reports missing paths with the project-relative path", async () => {
    const root = await project();
    await mkdir(path.join(root, "a"));
    await writeFile(path.join(root, "a", "x.yaml"), "x");
    await writeFile(path.join(root, "b.yaml"), "b");
    const source = createFileCatalogSource(root);
    expect(await source.readText(catalogPath("a/x.yaml"))).toBe("x");
    expect(await source.exists(catalogPath("a"))).toBe(true);
    expect(await source.exists(catalogPath("a/none.yaml"))).toBe(false);
    expect(await source.list(catalogPath("."))).toEqual([
      { name: "a", kind: "dir" },
      { name: "b.yaml", kind: "file" },
    ]);
    const missing = await source.readText(catalogPath("a/none.yaml")).catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(CatalogSourceError);
    expect((missing as CatalogSourceError).code).toBe("CATALOG_NOT_FOUND");
    expect((missing as CatalogSourceError).path).toBe("a/none.yaml");
    expect((missing as CatalogSourceError).message).not.toContain(root);
  });

  it("refuses a symlink that points outside the project", async () => {
    const root = await project();
    const outside = await project();
    await writeFile(path.join(outside, "secret.yaml"), "secret");
    await symlink(path.join(outside, "secret.yaml"), path.join(root, "link.yaml"));
    const source = createFileCatalogSource(root);
    await expect(source.readText(catalogPath("link.yaml"))).rejects.toMatchObject({
      code: "CATALOG_PATH_OUTSIDE_ROOT",
    });
  });

  it("follows a symlink that stays inside the project", async () => {
    const root = await project();
    await writeFile(path.join(root, "real.yaml"), "real");
    await symlink(path.join(root, "real.yaml"), path.join(root, "alias.yaml"));
    expect(await createFileCatalogSource(root).readText(catalogPath("alias.yaml"))).toBe("real");
  });
});

describe("pipelines load the same from every source", () => {
  const pipelineNames = async (): Promise<string[]> =>
    (await readdir(path.join(fixturesRoot, "pipelines"))).filter((name) => /\.pipeline\.ya?ml$/.test(name)).sort();

  /** The path wrapper shows absolute paths; strip the fixtures prefix so it compares with the relative ones. */
  function relativize<T>(value: T): T {
    const prefix = `${fixturesRoot}${path.sep}`;
    return JSON.parse(JSON.stringify(value).split(prefix).join("").split(JSON.stringify(fixturesRoot).slice(1, -1)).join(".")) as T;
  }

  it("matches for the file source, the memory source and the path wrapper", async () => {
    const memory = createMemoryCatalogSource(await readFolder(fixturesRoot));
    const file = createFileCatalogSource(fixturesRoot);
    const names = await pipelineNames();
    expect(names.length).toBeGreaterThan(50);
    let loaded = 0;

    for (const name of names) {
      const rel = catalogPath(`pipelines/${name}`);
      const fromMemory = await loadPipelineFromSourceOutcome(memory, rel, { requireIo: false });
      const fromFile = await loadPipelineFromSourceOutcome(file, rel, { requireIo: false });
      const fromPath = await loadPipelineOutcome(path.join(fixturesRoot, "pipelines", name), {
        cwd: fixturesRoot,
        projectRoot: fixturesRoot,
        requireIo: false,
      });

      if (name.includes("illegal")) {
        const codes = (outcome: typeof fromMemory) => (outcome.ok ? [] : outcome.issues.map((i) => i.code));
        expect(codes(fromFile), name).toEqual(codes(fromMemory));
        expect(codes(fromPath), name).toEqual(codes(fromMemory));
        continue;
      }
      expect(fromFile, name).toEqual(fromMemory);
      expect(relativize(fromPath), name).toEqual(fromMemory);
      if (fromMemory.ok) {
        loaded += 1;
        expect(fromMemory.value.pipeline.stages.length, name).toBeGreaterThan(0);
        expect(fromMemory.value.stages.map((stage) => stage.id), name).toEqual(fromMemory.value.pipeline.stages);
      } else {
        expect(fromMemory.issues.map((i) => i.message).join("\n"), name).not.toContain("must stay inside");
      }
    }
    expect(loaded).toBeGreaterThan(40);
  });

  it("keeps finding codes identical for pipelines that fail to load", async () => {
    const memory = createMemoryCatalogSource(await readFolder(fixturesRoot));
    const file = createFileCatalogSource(fixturesRoot);
    let failures = 0;
    for (const name of await pipelineNames()) {
      const rel = catalogPath(`pipelines/${name}`);
      const a = await loadPipelineFromSourceOutcome(memory, rel);
      const b = await loadPipelineFromSourceOutcome(file, rel);
      expect(a.ok, name).toBe(b.ok);
      if (!a.ok && !b.ok) {
        failures += 1;
        expect(b.issues.map((i) => i.code), name).toEqual(a.issues.map((i) => i.code));
      }
    }
    expect(failures).toBeGreaterThan(0);
  });
});

describe("paths stay inside the project", () => {
  const stage = STAGE_YAML;

  it("rejects an include that climbs above the root with pipeline.load_error", async () => {
    const source = createMemoryCatalogSource({
      "pipelines/main.pipeline.yaml": "id: main\ninclude:\n  - local: ../../frag.yaml\nstages:\n  - id: only\n    uses: ../only.stage.yaml\n",
      "only.stage.yaml": stage,
    });
    const outcome = await loadPipelineFromSourceOutcome(source, catalogPath("pipelines/main.pipeline.yaml"));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.issues[0]).toMatchObject({ code: "pipeline.load_error" });
    expect(outcome.issues[0]!.message).toContain("must stay inside the project folder");
  });

  it("rejects a uses: that climbs above the root with pipeline.load_error", async () => {
    const source = createMemoryCatalogSource({
      "main.pipeline.yaml": "id: main\nstages:\n  - id: only\n    uses: ../only.stage.yaml\n",
    });
    const outcome = await loadPipelineFromSourceOutcome(source, catalogPath("main.pipeline.yaml"));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.issues[0]).toMatchObject({ code: "pipeline.load_error" });
    expect(outcome.issues[0]!.message).toContain("must stay inside the project folder");
  });

  it("rejects the same climb through the path wrapper", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-outside-"));
    try {
      await mkdir(path.join(root, "project"));
      await writeFile(path.join(root, "only.stage.yaml"), stage);
      await writeFile(
        path.join(root, "project", "main.pipeline.yaml"),
        "id: main\nstages:\n  - id: only\n    uses: ../only.stage.yaml\n",
      );
      const projectRoot = path.join(root, "project");
      const outcome = await loadPipelineOutcome(path.join(projectRoot, "main.pipeline.yaml"), {
        cwd: projectRoot,
        projectRoot,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.issues[0]).toMatchObject({ code: "pipeline.load_error" });
      expect(outcome.issues[0]!.message).toContain("must stay inside the project folder");
      expect(outcome.issues[0]!.message).toContain(projectRoot);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still accepts an absolute uses: path that points inside the project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-absolute-"));
    try {
      await writeFile(path.join(root, "only.stage.yaml"), stage);
      await writeFile(
        path.join(root, "main.pipeline.yaml"),
        `id: main\nstages:\n  - id: only\n    uses: ${path.join(root, "only.stage.yaml")}\n`,
      );
      const inside = await loadPipelineOutcome(path.join(root, "main.pipeline.yaml"), { cwd: root, projectRoot: root });
      expect(inside.ok ? [] : inside.issues).toEqual([]);

      await writeFile(
        path.join(root, "outside.pipeline.yaml"),
        "id: main\nstages:\n  - id: only\n    uses: /etc/only.stage.yaml\n",
      );
      const outside = await loadPipelineOutcome(path.join(root, "outside.pipeline.yaml"), { cwd: root, projectRoot: root });
      expect(outside.ok).toBe(false);
      if (!outside.ok) expect(outside.issues[0]!.message).toContain("must stay inside the project folder");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an absolute-looking reference for a memory source", async () => {
    const source = createMemoryCatalogSource({
      "main.pipeline.yaml": "id: main\nstages:\n  - id: only\n    uses: /only.stage.yaml\n",
    });
    const outcome = await loadPipelineFromSourceOutcome(source, catalogPath("main.pipeline.yaml"));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.issues[0]).toMatchObject({ code: "pipeline.load_error" });
  });
});

describe("other source-based loaders", () => {
  it("loads a stage and a manifest from a memory source", async () => {
    const source = createMemoryCatalogSource({
      "stages/only.stage.yaml": STAGE_YAML,
      "stageflow.yaml": "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n",
    });
    const stageOutcome = await loadStageFromSourceOutcome(source, catalogPath("stages/only.stage.yaml"));
    expect(stageOutcome.ok ? [] : stageOutcome.issues).toEqual([]);
    const manifest = await loadStageflowManifestFromSourceOutcome(source);
    expect(manifest.ok ? [] : manifest.issues).toEqual([]);
    const missing = await loadStageflowManifestFromSourceOutcome(createMemoryCatalogSource({}));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.issues[0]!.message).toBe("Manifest not found: stageflow.yaml");
  });
});

describe("pipelines outside the project root", () => {
  it("keep loading through the path wrapper", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-external-"));
    try {
      await mkdir(path.join(root, "project"));
      await mkdir(path.join(root, "elsewhere"));
      await writeFile(
        path.join(root, "elsewhere", "only.stage.yaml"),
        STAGE_YAML,
      );
      await writeFile(
        path.join(root, "elsewhere", "main.pipeline.yaml"),
        "id: main\nstages:\n  - id: only\n    uses: ./only.stage.yaml\n",
      );
      const projectRoot = path.join(root, "project");
      const outcome = await loadPipelineOutcome(path.join(root, "elsewhere", "main.pipeline.yaml"), {
        cwd: projectRoot,
        projectRoot,
      });
      expect(outcome.ok ? [] : outcome.issues).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("tasks load from a source", () => {
  const taskYaml = "id: t1\ngoal: say hello\n";

  it("loads a task from a memory source and the same task through the path wrapper", async () => {
    const memory = await loadTaskFromSourceOutcome(
      createMemoryCatalogSource({ "tasks/a.task.yaml": taskYaml }),
      catalogPath("tasks/a.task.yaml"),
    );
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-task-"));
    try {
      await writeFile(path.join(root, "a.task.yaml"), taskYaml);
      const fromPath = await loadTaskOutcome(path.join(root, "a.task.yaml"));
      expect(fromPath.ok).toBe(memory.ok);
      if (fromPath.ok && memory.ok) expect(fromPath.value).toEqual(memory.value);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a missing task as task.load_error", async () => {
    const outcome = await loadTaskFromSourceOutcome(createMemoryCatalogSource({}), "missing.task.yaml" as CatalogPath);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.issues[0]).toMatchObject({ code: "task.load_error" });
  });
});
