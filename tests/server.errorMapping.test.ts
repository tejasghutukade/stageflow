import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { backupsDir } from "../src/runstore/backup.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { startUiServer } from "../src/server/http.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { closeServer } from "./helpers/closeServer.js";
import { netPipeline } from "./helpers/fixturePaths.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

let catalogRoot: string;
let cleanupCatalogRoot: () => Promise<void>;

beforeAll(async () => {
  const setup = await initTempGitRepo();
  catalogRoot = setup.root;
  cleanupCatalogRoot = setup.cleanup;
  for (const dir of ["pipelines", "tasks", "stages"]) {
    await cp(path.join(fixtures, dir), path.join(catalogRoot, dir), { recursive: true });
  }
  await writeFile(
    path.join(catalogRoot, "stageflow.yaml"),
    [
      "version: 1",
      "catalog:",
      "  pipelines:",
      "    - pipelines",
      "  tasks:",
      "    - tasks",
      "  patterns:",
      '    pipeline: "*.yaml"',
      '    task: "*.yaml"',
      "",
    ].join("\n"),
  );
  clearFindProjectRootCacheForTests();
});

afterAll(async () => {
  clearFindProjectRootCacheForTests();
  await cleanupCatalogRoot();
});

async function withServer(run: (base: string, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-http-errmap-"));
  const store = createRunStore({ rootDir: root });
  bindStageflowHomeForTests(root);
  await store.ensureProject(LOCAL_OWNER, catalogRoot);
  const started = await startUiServer({
    agent: scriptedFakeAgent([]),
    cwd: catalogRoot,
    rootDir: root,
    store,
    port: 0,
    uiDistDir: path.join(root, "missing-ui"),
  });
  const address = started.server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  try {
    await run(`http://127.0.0.1:${address.port}`, root);
  } finally {
    await closeServer(started.server);
  }
}

async function send(base: string, method: string, url: string, body?: string) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

describe("HTTP error mapping", () => {
  it("answers 400 for bad JSON and non-object bodies instead of 500", async () => {
    await withServer(async (base) => {
      for (const url of ["/api/runs", "/api/backup", "/api/restore", "/api/runs/some-run/cancel"]) {
        const bad = await send(base, "POST", url, "{not json");
        expect(bad.status, url).toBe(400);
        expect(bad.body.code, url).toBe("invalid_json");
        for (const raw of ["null", "42", '"text"', "[1]"]) {
          const res = await send(base, "POST", url, raw);
          expect(res.status, `${url} ${raw}`).toBe(400);
          expect(res.body.code, `${url} ${raw}`).toBe("invalid_body");
        }
      }
    });
  });

  it("caps request bodies with 413 payload_too_large", async () => {
    await withServer(async (base) => {
      const huge = JSON.stringify({ pad: "x".repeat(17 * 1024 * 1024) });
      const res = await send(base, "POST", "/api/runs", huge);
      expect(res.status).toBe(413);
      expect(res.body.code).toBe("payload_too_large");
      const small = await send(base, "POST", "/api/runs", JSON.stringify({ pad: "x".repeat(1024 * 1024) }));
      expect(small.status).toBe(400);
    });
  });

  it("keeps 413 payload_too_large on routes that answer other body errors themselves", async () => {
    await withServer(async (base) => {
      const huge = JSON.stringify({ pad: "x".repeat(17 * 1024 * 1024) });
      const routes: Array<[string, string]> = [
        ["POST", "/api/runs/some-run/stages/some-stage/answer"],
        ["POST", "/api/triggers"],
        ["POST", "/api/triggers/some-trigger/fire"],
        ["PUT", "/api/triggers/some-trigger"],
        ["PATCH", "/api/triggers/some-trigger"],
        ["POST", "/api/providers/anthropic/login"],
        ["POST", "/api/providers/anthropic/login/some-session/answer"],
        ["POST", "/api/project-mcp/import"],
        ["POST", "/api/evals"],
        ["POST", "/api/evals/sample"],
      ];
      for (const [method, url] of routes) {
        const res = await fetch(`${base}${url}`, {
          method,
          headers: { "Content-Type": "application/json", Origin: base },
          body: huge,
        });
        const body = (await res.json()) as Record<string, unknown>;
        expect(res.status, `${method} ${url}`).toBe(413);
        expect(body.code, `${method} ${url}`).toBe("payload_too_large");
      }
    });
  });

  it("answers 404 not_found for backup and archive downloads when the directory is missing", async () => {
    await withServer(async (base) => {
      const backup = await send(base, "GET", "/api/backup/missing.tar.gz");
      expect(backup.status).toBe(404);
      expect(backup.body.code).toBe("not_found");
      const archive = await send(base, "GET", "/api/archive/missing.tar.gz");
      expect(archive.status).toBe(404);
      expect(archive.body.code).toBe("not_found");
      await mkdir(backupsDir(globalStageflowHome()), { recursive: true });
      const again = await send(base, "GET", "/api/backup/missing.tar.gz");
      expect(again.status).toBe(404);
      expect(again.body.code).toBe("not_found");
    });
  });

  it("answers 400 invalid_id for workshop build and session ids that escape the store", async () => {
    await withServer(async (base) => {
      const id = encodeURIComponent("../../evil");
      const requests: Array<[string, string, string | undefined]> = [
        ["GET", `/api/workshop/builds/${id}`, undefined],
        ["PUT", `/api/workshop/builds/${id}`, JSON.stringify({ title: "x" })],
        ["GET", `/api/workshop/sessions/${id}`, undefined],
        ["PUT", `/api/workshop/sessions/${id}`, JSON.stringify({ title: "x" })],
      ];
      for (const [method, url, body] of requests) {
        const res = await send(base, method, url, body);
        expect(res.status, `${method} ${url} ${JSON.stringify(res)}`).not.toBe(500);
        expect([400, 404], `${method} ${url}`).toContain(res.status);
      }
    });
  });

  it("answers 400 for a corrupt restore archive without staging anything", async () => {
    await withServer(async (base) => {
      const dir = backupsDir(globalStageflowHome());
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "corrupt.tar.gz"), "this is not a gzip archive");
      const res = await send(base, "POST", "/api/restore", JSON.stringify({ backup: "corrupt.tar.gz" }));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("restore_invalid_archive");
      expect(existsSync(path.join(globalStageflowHome(), "restore-pending"))).toBe(false);
      const missing = await send(base, "POST", "/api/restore", JSON.stringify({ backup: "nope.tar.gz" }));
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe("restore_not_found");
    });
  });

  it("answers 400 invalid_path for malformed percent-encoding in path segments", async () => {
    await withServer(async (base) => {
      for (const url of ["/api/tasks/%zz", "/api/runs/%zz/changes", "/api/workshop/builds/%zz"]) {
        const res = await send(base, "GET", url);
        expect(res.status, url).toBe(400);
        expect(res.body.code, url).toBe("invalid_path");
      }
    });
  });

  it("rejects maxConcurrent above the upper bound", async () => {
    await withServer(async (base) => {
      const high = await send(base, "POST", "/api/settings", JSON.stringify({ maxConcurrent: 100000 }));
      expect(high.status).toBe(400);
      expect(high.body.code).toBe("invalid_settings");
      const ok = await send(base, "POST", "/api/settings", JSON.stringify({ maxConcurrent: 64 }));
      expect(ok.status).toBe(200);
    });
  });

  it("answers 404 task_not_found without leaking the absolute path", async () => {
    await withServer(async (base, root) => {
      const res = await send(
        base,
        "POST",
        "/api/runs",
        JSON.stringify({ pipeline: netPipeline("single"), task: "tasks/does-not-exist.task.yaml" }),
      );
      expect(res.status, JSON.stringify(res)).toBe(404);
      expect(res.body.code).toBe("task_not_found");
      expect(JSON.stringify(res.body)).not.toContain(catalogRoot);
      expect(JSON.stringify(res.body)).not.toContain(root);
    });
  });

  it("carries stable codes on stage retry and resume failures", async () => {
    await withServer(async (base) => {
      const retry = await send(base, "POST", "/api/runs/missing-run/stages/s/retry", "{}");
      expect(retry.status).toBe(404);
      expect(retry.body.code).toBe("run_not_found");
      const resume = await send(base, "POST", "/api/runs/missing-run/stages/s/resume", "{}");
      expect(resume.status).toBe(404);
      expect(resume.body.code).toBe("run_not_found");
    });
  });
});
