import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { pinPipelineRevision } from "../src/runtime/pinCatalogRevision.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const READ = "r".repeat(32);
const DRIVE = "d".repeat(32);

async function closeServer(server: {
  close: (cb: (err?: Error | null) => void) => void;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("run catalog snapshot API", () => {
  it("returns revision sources and disk status; save-catalog refuses path runs", async () => {
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      await mkdir(path.join(home, "proj-prefix"), { recursive: true });
      const project = await mkdtemp(path.join(home, "proj-prefix", "proj-"));
      await writeFile(
        path.join(project, "stageflow.yaml"),
        "version: 1\ncatalog:\n  pipelines: ['.']\n  tasks: ['tasks']\n",
      );
      await mkdir(path.join(project, "tasks"), { recursive: true });
      const pipelinePath = path.join(project, "snap.pipeline.yaml");
      await writeFile(
        pipelinePath,
        [
          "id: snap",
          "stages:",
          "  - id: work",
          "    entry: true",
          "    system_prompt: snap prompt",
          "    model: anthropic/claude-sonnet-4-5",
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
      const taskPath = path.join(project, "tasks", "snap.task.yaml");
      await writeFile(taskPath, "id: snap-task\ngoal: g\n");

      const store = createRunStore({ rootDir: home, openerMode: "migrate" });
      await store.ensureProject(LOCAL_OWNER, project);
      const pinned = await pinPipelineRevision({
        store,
        owner: LOCAL_OWNER,
        projectRoot: project,
        pipelineFile: pipelinePath,
      });
      expect(pinned).toBeDefined();
      const created = await store.createRun({
        owner: LOCAL_OWNER,
        pipelineId: "snap",
        taskYaml: "id: snap-task\ngoal: g\n",
        pipelinePath,
        taskPath: path.relative(project, taskPath).replace(/\\/g, "/"),
        projectRoot: project,
        pipelineDag: linearCompatDagSnapshot(["work"]),
        catalogRevision: pinned!.hash,
        runManifest: {
          manifest_version: 1,
          run_id: "pending",
          created_at: new Date().toISOString(),
          host: {
            stageflow_version: "0.24.0",
            build_sha: "t",
            image_digest: null,
            schema_version: 6,
          },
          caller: { caller_id: "default", surface: "rest" },
          binding: { kind: "unbound" },
          pipeline: { source: "path", path: pipelinePath, bytes_sha256: "x", body: null },
          task: { source: "path", path: taskPath, bytes_sha256: "y", body: "id: snap-task\ngoal: g\n" },
          skills: [],
          stages: [],
          toolchain: [],
        },
      });

      const tokens = loadControlTokens({
        STAGEFLOW_CONTROL_TOKEN: DRIVE,
        STAGEFLOW_READ_TOKEN: READ,
      });
      const started = await startMcpServer({
        cwd: project,
        rootDir: home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: tokens,
      });
      try {
        const snapRes = await fetch(
          `${started.url}/api/runs/${encodeURIComponent(created.runId)}/catalog-snapshot`,
          { headers: { Authorization: `Bearer ${READ}` } },
        );
        expect(snapRes.status).toBe(200);
        const snap = (await snapRes.json()) as {
          files: Array<{ path: string; disk_status: string; content: string }>;
          save_available: boolean;
        };
        expect(snap.save_available).toBe(false);
        expect(snap.files.length).toBeGreaterThanOrEqual(1);
        expect(snap.files.some((f) => f.disk_status === "unchanged")).toBe(true);

        await writeFile(pipelinePath, `${await readFile(pipelinePath, "utf8")}# touched\n`);
        const snap2 = await fetch(
          `${started.url}/api/runs/${encodeURIComponent(created.runId)}/catalog-snapshot`,
          { headers: { Authorization: `Bearer ${READ}` } },
        );
        const body2 = (await snap2.json()) as {
          files: Array<{ path: string; disk_status: string }>;
        };
        expect(body2.files.some((f) => f.path.endsWith("snap.pipeline.yaml") && f.disk_status === "modified")).toBe(
          true,
        );

        const saveRes = await fetch(
          `${started.url}/api/runs/${encodeURIComponent(created.runId)}/save-catalog`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${DRIVE}`,
              "Content-Type": "application/json",
            },
            body: "{}",
          },
        );
        expect(saveRes.status).toBe(409);
      } finally {
        await closeServer(started.server);
      }
    });
  });

  it("redacts secret-shaped values in the snapshot body", async () => {
    await withIsolatedHome(async () => {
      const home = globalStageflowHome();
      const store = createRunStore({ rootDir: home, openerMode: "migrate" });
      const secret = `sk-ant-api03-${"a1B2".repeat(12)}`;
      const { runId } = await store.createRun({
        owner: LOCAL_OWNER,
        pipelineId: "leaky",
        taskYaml: "id: t\ngoal: g\n",
        pipelineDag: linearCompatDagSnapshot(["work"]),
        pipelineBody: JSON.stringify({ id: "leaky", stages: [{ id: "work", system_prompt: `use ${secret}` }] }),
        pipelineSource: "inline",
      });
      const started = await startMcpServer({
        cwd: home,
        rootDir: home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE, STAGEFLOW_READ_TOKEN: READ }),
      });
      try {
        const res = await fetch(`${started.url}/api/runs/${encodeURIComponent(runId)}/catalog-snapshot`, {
          headers: { Authorization: `Bearer ${READ}` },
        });
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain(secret);
        const denied = await fetch(`${started.url}/api/runs/${encodeURIComponent(runId)}/save-catalog`, {
          method: "POST",
          headers: { Authorization: `Bearer ${READ}`, "Content-Type": "application/json" },
          body: "{}",
        });
        expect([401, 403]).toContain(denied.status);
      } finally {
        await closeServer(started.server);
      }
    });
  });
});
