import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compilePipelineRevision, pipelineRevisionHash, REVISION_FORMAT_VERSION } from "../src/catalog/revision.js";
import { sha256Hex } from "../src/util/canonicalJson.js";
import { catalogPath, type CatalogPath } from "../src/config/catalogSource.js";
import { createFileCatalogSource } from "../src/config/fileCatalogSource.js";
import { createMemoryCatalogSource } from "../src/config/memoryCatalogSource.js";
import { loadPipelineFromSourceOutcome } from "../src/config/loadPipeline.js";

const fixturesRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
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

const pipelineFiles = (await readdir(path.join(fixturesRoot, "pipelines")))
  .filter((n) => n.endsWith(".pipeline.yaml"))
  .map((n) => catalogPath(`pipelines/${n}`));

const fileSource = createFileCatalogSource(fixturesRoot);
const allFiles = await readFolder(fixturesRoot);

describe("pipeline revisions", () => {
  it("is deterministic and identical across file and memory sources", async () => {
    const memory = createMemoryCatalogSource(allFiles);
    let compiledCount = 0;
    for (const entry of pipelineFiles) {
      const legacy = await loadPipelineFromSourceOutcome(fileSource, entry);
      const a = await compilePipelineRevision(fileSource, entry, {});
      if (!legacy.ok) {
        expect(a.ok).toBe(false);
        if (!a.ok) expect(a.issues).toEqual(legacy.issues);
        continue;
      }
      expect(a.ok).toBe(true);
      if (!a.ok) continue;
      compiledCount += 1;
      const b = await compilePipelineRevision(fileSource, entry, {});
      const c = await compilePipelineRevision(memory, entry, {});
      expect(b.ok && c.ok).toBe(true);
      if (!b.ok || !c.ok) continue;
      expect(b.value.revision.hash).toBe(a.value.revision.hash);
      expect(b.value.revision.compiled).toEqual(a.value.revision.compiled);
      expect(c.value.revision.hash).toBe(a.value.revision.hash);
      expect(a.value.revision.hash).toBe(pipelineRevisionHash(a.value.revision.key));
      const paths = a.value.revision.key.files.map((f) => f.path);
      expect(paths).toEqual([...paths].sort());
      expect(new Set(paths).size).toBe(paths.length);
    }
    expect(compiledCount).toBeGreaterThan(10);
  });

  it("round-trips through its sources", async () => {
    const entry = catalogPath("pipelines/linear-explicit.pipeline.yaml");
    const first = await compilePipelineRevision(fileSource, entry, {});
    if (!first.ok) throw new Error("compile failed");
    const again = await compilePipelineRevision(createMemoryCatalogSource(first.value.sources), entry, {});
    if (!again.ok) throw new Error("recompile failed");
    expect(again.value.revision).toEqual(first.value.revision);
  });

  it("golden hash for linear-explicit", async () => {
    const out = await compilePipelineRevision(fileSource, catalogPath("pipelines/linear-explicit.pipeline.yaml"), {});
    if (!out.ok) throw new Error("compile failed");
    // If this changes, you changed the revision key format; bump REVISION_FORMAT_VERSION.
    expect(out.value.revision.hash).toBe("sha256:44ed1630109386b750c4f9db0ecead177548202371e3a23192b0a67d21dbddcc");
  });

  it("contains no host paths", async () => {
    for (const entry of pipelineFiles) {
      const out = await compilePipelineRevision(fileSource, entry, {});
      if (!out.ok) continue;
      const json = JSON.stringify(out.value.revision);
      expect(json).not.toContain(fixturesRoot);
      expect(json).not.toContain(homedir());
    }
  });

  it("is sensitive to bytes in read files only", async () => {
    const entry = catalogPath("pipelines/linear-explicit.pipeline.yaml");
    const base = await compilePipelineRevision(createMemoryCatalogSource(allFiles), entry, {});
    if (!base.ok) throw new Error("compile failed");
    const stage = "stages/clarify.yaml";
    const touched = await compilePipelineRevision(
      createMemoryCatalogSource({ ...allFiles, [stage]: `${allFiles[stage]}\n# edited\n` }),
      entry,
      {},
    );
    if (!touched.ok) throw new Error("compile failed");
    expect(touched.value.revision.hash).not.toBe(base.value.revision.hash);

    const unrelated = "stages/branch-a.yaml";
    const same = await compilePipelineRevision(
      createMemoryCatalogSource({ ...allFiles, [unrelated]: `${allFiles[unrelated]}\n# edited\n` }),
      entry,
      {},
    );
    if (!same.ok) throw new Error("compile failed");
    expect(same.value.revision.hash).toBe(base.value.revision.hash);
  });

  it("is sensitive to an attached function body", async () => {
    const entry = catalogPath("pipelines/function-verify.pipeline.yaml");
    const fn = "functions/score.function.yaml";
    const pipeline = allFiles["pipelines/function-verify.pipeline.yaml"]!.replace(
      "        function: score\n",
      "        function: score\n        grants:\n          - id: report\n            type: file\n            root: artifacts\n            path: report.json\n            access: read\n",
    );
    const files = { ...allFiles, "pipelines/function-verify.pipeline.yaml": pipeline };
    const base = await compilePipelineRevision(createMemoryCatalogSource(files), entry, {});
    const changed = await compilePipelineRevision(
      createMemoryCatalogSource({ ...files, [fn]: files[fn]!.replace("passed: true", "passed: false") }),
      entry,
      {},
    );
    if (!base.ok || !changed.ok) throw new Error(JSON.stringify(base.ok ? changed : base));
    expect(base.value.revision.key.files.map((f) => f.path)).toContain(fn as CatalogPath);
    expect(changed.value.revision.hash).not.toBe(base.value.revision.hash);
  });

  it("matches the worked example in docs/catalog-revisions.md", () => {
    const key = {
      revision_format: REVISION_FORMAT_VERSION,
      kind: "pipeline" as const,
      pipeline_id: "p",
      entry: catalogPath("p.pipeline.yaml"),
      files: [
        {
          path: catalogPath("p.pipeline.yaml"),
          sha256: sha256Hex("id: p\nstages:\n  - id: s\n    uses: s.yaml\n"),
        },
        { path: catalogPath("s.yaml"), sha256: sha256Hex("id: s\nsystem_prompt: Say hello.\n") },
      ],
    };
    expect(pipelineRevisionHash(key)).toBe(
      "sha256:ac07ecd3e467d5453b8965aa7f386119b13eb7ace909606bf783a9766c95a8d0",
    );
  });
});
