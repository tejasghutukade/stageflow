import { realpathSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createDraftPackage, type DraftPackage } from "../src/config/draftPackage.js";
import {
  catalogScanRootForDirectory,
  defaultWorkshopPackageDirectory,
  ensureCatalogScanRoot,
  resetManifestLocksForTests,
} from "../src/config/ensureCatalogScanRoot.js";
import { createTrigger } from "../src/config/createTrigger.js";
import { getCatalogScanPaths } from "../src/config/browseCatalog.js";
import { catalogContextFromStageflow } from "../src/config/resolveCatalogContext.js";
import { resolveStageflowContext } from "../src/project/resolveStageflowContext.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { publishDraftPackage } from "../src/config/publishDraftPackage.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { startUiServer } from "../src/server/http.js";
import { initTempGitRepo } from "./helpers/projectContext.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
const MODEL = "anthropic/claude-sonnet-4-5";

const CATALOG_MANIFEST = [
  "version: 1",
  "catalog:",
  "  pipelines:",
  "    - examples",
  "  tasks:",
  "    - examples",
  "",
].join("\n");

function catalogDraft(id: string): DraftPackage {
  return {
    pipeline: {
      id,
      stages: [
        {
          id: "plan",
          entry: true,
          system_prompt: "Plan the work.",
          model: MODEL,
          io: {
            input: { schema: { type: "object" } },
            output: { schema: { type: "object" } },
          },
        },
      ],
    },
  };
}

describe("ensureCatalogScanRoot", () => {
  it("maps untitled saves onto one shared workshop root", () => {
    expect(defaultWorkshopPackageDirectory("LinkedIn Candidate Search")).toBe(
      "workshop/linkedin-candidate-search",
    );
    expect(
      defaultWorkshopPackageDirectory("LinkedIn Candidate Search", "workspace"),
    ).toBe("linkedin-candidate-search");
    expect(catalogScanRootForDirectory("workshop/linkedin-candidate-search")).toBe(
      "workshop",
    );
    expect(catalogScanRootForDirectory("examples/linkedin-candidate-search")).toBe(
      "examples/linkedin-candidate-search",
    );
    expect(catalogScanRootForDirectory("pipelines/policy-check")).toBe("pipelines");
  });

  it("adds workshop once to pipelines and tasks", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-root-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    await writeFile(
      manifestPath,
      "version: 1\ncatalog:\n  pipelines:\n    - examples\n  tasks:\n    - examples\n",
      "utf8",
    );
    expect(
      (await ensureCatalogScanRoot(root, "workshop/linkedin-candidate-search")).changed,
    ).toBe(true);
    expect((await ensureCatalogScanRoot(root, "workshop/another")).changed).toBe(false);
    const text = await readFile(manifestPath, "utf8");
    expect(text.match(/- workshop/g)).toHaveLength(2);
  });

  it("creates catalog.triggers with the directory when the key is missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-triggers-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    await writeFile(
      manifestPath,
      "version: 1\ncatalog:\n  pipelines:\n    - examples\n  tasks:\n    - examples\n",
      "utf8",
    );
    expect((await ensureCatalogScanRoot(root, "e2e", ["triggers"])).changed).toBe(true);
    const text = await readFile(manifestPath, "utf8");
    expect(text).toMatch(/triggers:\s*\n\s*- e2e/);
  });

  it("creates catalog.evals with implicit default plus directory when the key is missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-evals-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    await writeFile(
      manifestPath,
      "version: 1\ncatalog:\n  pipelines:\n    - examples\n  tasks:\n    - examples\n",
      "utf8",
    );
    expect((await ensureCatalogScanRoot(root, "e2e", ["evals"])).changed).toBe(true);
    const text = await readFile(manifestPath, "utf8");
    expect(text).toMatch(/evals:\s*\n\s*- evals\n\s*- e2e/);
  });

  it("does not warn when the manifest is missing and the implicit evals default already covers the folder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-no-manifest-"));
    const result = await ensureCatalogScanRoot(root, "evals", ["evals"]);
    expect(result).toEqual({ changed: false });
  });

  it("does not create a manifest when pipelines/tasks are saved and stageflow.yaml is missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-no-manifest-pipeline-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    const result = await ensureCatalogScanRoot(root, "pipelines");
    expect(result).toEqual({ changed: false });
    await expect(readFile(manifestPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("warns when triggers are saved and stageflow.yaml is missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-no-manifest-trigger-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    const result = await ensureCatalogScanRoot(root, "triggers", ["triggers"]);
    expect(result.changed).toBe(false);
    expect(result.warning?.code).toBe("trigger.outside_trigger_root");
    expect(result.warning?.message).toContain("No stageflow.yaml found");
    await expect(readFile(manifestPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not write the manifest when the directory is already covered by the implicit evals default", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-evals-covered-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    const manifest =
      "version: 1\ncatalog:\n  pipelines:\n    - examples\n  tasks:\n    - examples\n";
    await writeFile(manifestPath, manifest, "utf8");
    expect((await ensureCatalogScanRoot(root, "evals", ["evals"])).changed).toBe(false);
    expect(await readFile(manifestPath, "utf8")).toBe(manifest);
  });

  it("registers the exact trigger folder for workshop/* instead of the shared workshop root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-catalog-triggers-exact-"));
    const manifestPath = path.join(root, "stageflow.yaml");
    await writeFile(
      manifestPath,
      "version: 1\ncatalog:\n  pipelines:\n    - examples\n  tasks:\n    - examples\n",
      "utf8",
    );
    await ensureCatalogScanRoot(root, "workshop/foo", ["triggers"]);
    const text = await readFile(manifestPath, "utf8");
    expect(text).toMatch(/triggers:\s*\n\s*- workshop\/foo/);
    expect(text).not.toMatch(/triggers:\s*\n\s*- workshop\n/);
  });

  it("serializes concurrent manifest updates", async () => {
    resetManifestLocksForTests();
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
          "  - id: plan",
          "    system_prompt: x",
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
      await writeFile(path.join(root, "tasks", "my-task.task.yaml"), "id: my-task\ngoal: g\n");
      clearFindProjectRootCacheForTests();

      const body = {
        pipeline: "hello",
        task: "my-task",
        kind: "manual" as const,
      };
      const [a, b] = await Promise.all([
        createTrigger(root, { ...body, directory: "dir-a", id: "ta" }),
        createTrigger(root, { ...body, directory: "dir-b", id: "tb" }),
      ]);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);

      const ctx = catalogContextFromStageflow(await resolveStageflowContext(root));
      const scan = await getCatalogScanPaths(ctx);
      const listed = scan?.triggerPaths ?? [];
      expect(listed.some((p) => p.replace(/\\/g, "/").endsWith("dir-a/ta.trigger.yaml"))).toBe(true);
      expect(listed.some((p) => p.replace(/\\/g, "/").endsWith("dir-b/tb.trigger.yaml"))).toBe(true);

      const manifest = await readFile(path.join(root, "stageflow.yaml"), "utf8");
      expect(manifest).toMatch(/dir-a/);
      expect(manifest).toMatch(/dir-b/);
    } finally {
      resetManifestLocksForTests();
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});

describe("publishDraftPackage catalog scan", () => {
  it("skips stageflow.yaml edits for workspace catalog writes", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const manifestPath = path.join(root, "stageflow.yaml");
      await writeFile(manifestPath, CATALOG_MANIFEST, "utf8");
      const published = await publishDraftPackage(
        root,
        {
          directory: "demo",
          draft: catalogDraft("demo"),
        },
        "create",
        { catalogRootKind: "workspace" },
      );
      expect(published.write.ok).toBe(true);
      expect(published.catalogChanged).toBe(false);
      expect(await readFile(manifestPath, "utf8")).toBe(CATALOG_MANIFEST);
    } finally {
      await cleanup();
    }
  });

  it("lists workshop after a successful create", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const manifestPath = path.join(root, "stageflow.yaml");
      await writeFile(manifestPath, CATALOG_MANIFEST, "utf8");
      const published = await publishDraftPackage(
        root,
        {
          directory: "workshop/demo",
          draft: catalogDraft("demo"),
        },
        "create",
      );
      expect(published.write.ok).toBe(true);
      expect(published.catalogChanged).toBe(true);
      const text = await readFile(manifestPath, "utf8");
      expect(text).toMatch(/pipelines:[\s\S]*- workshop/);
      expect(text).toMatch(/tasks:[\s\S]*- workshop/);
    } finally {
      await cleanup();
    }
  });

  it("lists a named directory outside workshop", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const manifestPath = path.join(root, "stageflow.yaml");
      await writeFile(manifestPath, CATALOG_MANIFEST, "utf8");
      const published = await publishDraftPackage(
        root,
        {
          directory: "notes",
          draft: catalogDraft("notes-demo"),
        },
        "create",
      );
      expect(published.write.ok).toBe(true);
      expect(published.catalogChanged).toBe(true);
      const text = await readFile(manifestPath, "utf8");
      expect(text).toMatch(/pipelines:[\s\S]*- notes/);
      expect(text).toMatch(/tasks:[\s\S]*- notes/);
    } finally {
      await cleanup();
    }
  });

  it("leaves the catalog unchanged when create fails", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const manifestPath = path.join(root, "stageflow.yaml");
      await writeFile(manifestPath, CATALOG_MANIFEST, "utf8");
      const published = await publishDraftPackage(
        root,
        {
          directory: "workshop/bad",
          draft: {
            pipeline: {
              id: "bad",
              stages: [{ id: "plan", system_prompt: "x", model: MODEL }],
            },
          },
        },
        "create",
      );
      expect(published.write.ok).toBe(false);
      expect(published.catalogChanged).toBe(false);
      const text = await readFile(manifestPath, "utf8");
      expect(text).toBe(CATALOG_MANIFEST);
    } finally {
      await cleanup();
    }
  });
});

describe("draft HTTP catalog scan", () => {
  async function withDraftServer(root: string) {
    const store = createRunStore({ rootDir: root });
    await store.ensureProject(LOCAL_OWNER, root);
    const started = await startUiServer({
      agent: scriptedFakeAgent([]),
      cwd: root,
      rootDir: root,
      store,
      port: 0,
      uiDistDir: path.join(root, "missing-ui"),
    });
    const address = started.server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    return {
      base: `http://127.0.0.1:${address.port}`,
      async close() {
        await new Promise<void>((resolve, reject) => {
          started.server.close((err) => (err ? reject(err) : resolve()));
        });
        await store.close();
      },
    };
  }

  it("POST /api/drafts/create lists workshop", async () => {
    const { root, cleanup } = await initTempGitRepo();
    const manifestPath = path.join(root, "stageflow.yaml");
    await writeFile(manifestPath, CATALOG_MANIFEST, "utf8");
    const server = await withDraftServer(root);
    try {
      const res = await fetch(`${server.base}/api/drafts/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project_root: root,
          directory: "workshop/http-demo",
          draft: catalogDraft("http-demo"),
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(201);
      expect(body.catalogChanged).toBeUndefined();
      expect(body.pipelinePath).toBe("workshop/http-demo/http-demo.pipeline.yaml");
      expect(body).toEqual(
        expect.objectContaining({
          pipelinePath: "workshop/http-demo/http-demo.pipeline.yaml",
          stagePaths: [],
        }),
      );
      expect(realpathSync(String(body.project_root))).toBe(realpathSync(root));
      expect(body.root_kind).toBe("registered");
      expect(body.read_only).toBe(false);
      const text = await readFile(manifestPath, "utf8");
      expect(text).toMatch(/pipelines:[\s\S]*- workshop/);
      expect(text).toMatch(/tasks:[\s\S]*- workshop/);
    } finally {
      await server.close();
      await cleanup();
    }
  });

  it("POST /api/drafts/overwrite lists the named directory", async () => {
    const { root, cleanup } = await initTempGitRepo();
    const manifestPath = path.join(root, "stageflow.yaml");
    await writeFile(manifestPath, CATALOG_MANIFEST, "utf8");
    const created = await createDraftPackage(root, {
      directory: "notes",
      draft: catalogDraft("notes-http"),
    });
    expect(created.ok).toBe(true);
    expect(await readFile(manifestPath, "utf8")).toBe(CATALOG_MANIFEST);
    const server = await withDraftServer(root);
    try {
      const res = await fetch(`${server.base}/api/drafts/overwrite`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project_root: root,
          directory: "notes",
          draft: catalogDraft("notes-http"),
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      expect(body.catalogChanged).toBeUndefined();
      expect(Object.keys(body).sort()).toEqual([
        "catalog_root_path",
        "fileHashes",
        "pipeline",
        "pipelinePath",
        "project_root",
        "read_only",
        "root_kind",
        "stagePaths",
      ]);
      expect(realpathSync(String(body.catalog_root_path))).toBe(realpathSync(root));
      expect(realpathSync(String(body.project_root))).toBe(realpathSync(root));
      expect(body.root_kind).toBe("registered");
      expect(body.read_only).toBe(false);
      const text = await readFile(manifestPath, "utf8");
      expect(text).toMatch(/pipelines:[\s\S]*- notes/);
      expect(text).toMatch(/tasks:[\s\S]*- notes/);
    } finally {
      await server.close();
      await cleanup();
    }
  });
});
