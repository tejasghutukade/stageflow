import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/memoryStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { runArtifactCommand } from "../src/cli/artifactCommand.js";
import { runRunsCommand } from "../src/cli/runsCommand.js";
import { MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { createHost, type HostStores, type StageflowHost } from "../src/host/index.js";
import { MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import type { StagePort } from "../src/agent/port.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { EnsureGlobalServiceResult } from "../src/server/ensureGlobalService.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { alreadyUp } from "./helpers/testInProcessService.js";
import { withEnv } from "./helpers/withEnv.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function project(): Promise<string> {
  const root = await scratch("sf-cli-host-");
  for (const dir of ["pipelines", "stages", "tasks"]) {
    await cp(path.join(FIXTURES_ROOT, dir), path.join(root, dir), { recursive: true });
  }
  return root;
}

async function sqliteFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (/\.db(-wal|-shm|-journal)?$/.test(entry.name)) found.push(path.relative(dir, child));
    }
  };
  await walk(dir);
  return found;
}

async function poll(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function capture() {
  const logs: string[] = [];
  const errors: string[] = [];
  return { logs, errors, io: { log: (line: string) => logs.push(line), error: (line: string) => errors.push(line) } };
}

const hostUp = async () => "up" as const;

describe("sf runs and sf artifact publish against a Host on injected stores", () => {
  it("reads runs and waiting gates, and publishes into the Host's stores, with no SQLite file", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await project();
      const run = new MemoryRunStore({ workspaceRoot: await scratch("sf-cli-host-ws-") });
      const artifacts = new MemoryArtifactStore();
      const stores: HostStores = {
        run,
        runEvents: new MemoryRunEventStore({ runs: run }),
        revisions: run.revisions,
        timers: new MemoryTimerStore(),
        inboundEvents: new MemoryInboundEventStore(),
        artifacts,
      };
      const prompt: AskOperatorPrompt = { kind: "free_text", id: "prompt-1", message: "Name the module" };
      const host: StageflowHost = await createHost({
        stores,
        blobs: new MemoryBlobStore(),
        agent: stageKeyedAgent({
          clarify: [{ type: "wait_then_emit", waitRequests: [prompt], envelope: okEnvelope("clarify") }],
        }),
        rootDir,
        cwd: rootDir,
        listen: { port: 0 },
        uiDistDir: path.join(rootDir, "no-ui"),
      });
      cleanups.push(() => host.close());
      await run.ensureProject(LOCAL_OWNER, rootDir);

      const started = await host.manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: path.join(rootDir, "pipelines", "single.pipeline.yaml"),
        task: path.join(rootDir, "tasks", "sample.task.yaml"),
        projectRoot: rootDir,
      });
      if (!started.ok) throw new Error(`start failed: ${started.reason}`);
      const runId = started.runId;
      await poll(
        async () => (await run.readRun(LOCAL_OWNER, runId)).stages[0]?.status === "waiting_for_input",
        "gate opens",
      );

      const cliOptions = { hostBaseUrl: host.url, ensureService: alreadyUp, probeHost: hostUp };

      const waiting = capture();
      expect(await runRunsCommand(["waiting", "--json"], { ...cliOptions, io: waiting.io })).toBe(0);
      expect(JSON.parse(waiting.logs.join("\n")).waiting).toEqual([
        expect.objectContaining({ runId, stageId: "clarify", waiting_prompt_id: "prompt-1" }),
      ]);

      const listed = capture();
      expect(await runRunsCommand(["list", "--json"], { ...cliOptions, io: listed.io })).toBe(0);
      expect(JSON.parse(listed.logs.join("\n")).runs.map((item: { run_id: string }) => item.run_id)).toEqual([runId]);

      const shown = capture();
      expect(await runRunsCommand(["show", "--run", runId, "--json"], { ...cliOptions, io: shown.io })).toBe(0);
      expect(JSON.parse(shown.logs.join("\n")).run_id).toBe(runId);

      const note = path.join(rootDir, "note.md");
      await writeFile(note, "# published from the CLI");
      const published = capture();
      expect(
        await runArtifactCommand(
          [
            "publish",
            "--owner", "sales:summarize",
            "--id", "cli-note",
            "--kind", "static.markdown",
            "--title", "CLI note",
            "--project-root", rootDir,
            "--file", note,
            "--json",
          ],
          { ...cliOptions, cwd: rootDir, io: published.io },
        ),
      ).toBe(0);
      expect(JSON.parse(published.logs.join("\n"))).toMatchObject({ version: 1, unchanged: false });

      const content = await fetch(
        `${host.url}/api/artifacts/${encodeURIComponent("stage:sales:summarize")}/cli-note/content?project_root=${encodeURIComponent(rootDir)}`,
      );
      expect(content.status).toBe(200);
      expect(await content.text()).toContain("# published from the CLI");

      expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
    });
  });

  it("reports a Host that refuses the read instead of reading local files", async () => {
    const refusing = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      void import("node:http").then(({ createServer }) => {
        const server = createServer((_req, res) => {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
        });
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : 0;
          resolve({
            url: `http://127.0.0.1:${port}`,
            close: () => new Promise((done) => server.close(() => done())),
          });
        });
      });
    });
    cleanups.push(refusing.close);
    const cliOptions = { hostBaseUrl: refusing.url, ensureService: alreadyUp, probeHost: hostUp };

    for (const args of [["waiting"], ["list"], ["show", "--run", "r1"], ["verify", "--run", "r1", "--stage", "s"], ["wait", "--run", "r1"]]) {
      const refused = capture();
      expect(await runRunsCommand([...args, "--json"], { ...cliOptions, io: refused.io }), args.join(" ")).toBe(1);
      // verify reports errors as text on stderr, with or without --json; the others print a JSON error.
      expect([...refused.logs, ...refused.errors].join("\n"), args.join(" ")).toMatch(/refused the request \(status 401\)/);
    }

    const rootDir = await project();
    const note = path.join(rootDir, "note.md");
    await writeFile(note, "# refused");
    const published = capture();
    expect(
      await runArtifactCommand(
        ["publish", "--owner", "sales:summarize", "--id", "n", "--kind", "static.markdown", "--title", "N", "--file", note, "--json"],
        { ...cliOptions, cwd: rootDir, io: published.io },
      ),
    ).toBe(1);
    expect(JSON.parse(published.logs.join("\n"))).toMatchObject({ code: "artifact.host_refused" });
    expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
  });

  it("verifies, waits, lists by a relative pipeline path and shows published artifacts through the Host", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const rootDir = await project();
      const run = new MemoryRunStore({ workspaceRoot: await scratch("sf-cli-host-ws-") });
      const stores: HostStores = {
        run,
        runEvents: new MemoryRunEventStore({ runs: run }),
        revisions: run.revisions,
        timers: new MemoryTimerStore(),
        inboundEvents: new MemoryInboundEventStore(),
        artifacts: new MemoryArtifactStore(),
      };
      const agent: StagePort = {
        openStage(input) {
          const handle = scriptedFakeAgent([{ type: "emit", envelope: okEnvelope(input.stage.id) }]).openStage(input);
          return {
            stageId: handle.stageId,
            async next() {
              await input.publishArtifact!({
                id: "weekly-note",
                kind: "static.markdown",
                title: "Weekly note",
                bytes: Buffer.from("# from the stage"),
              });
              return handle.next();
            },
            deliverAnswer: (answer) => handle.deliverAnswer(answer),
            close: (options) => handle.close(options),
          };
        },
      };
      const host = await createHost({
        stores,
        blobs: new MemoryBlobStore(),
        agent,
        rootDir,
        cwd: rootDir,
        listen: { port: 0 },
        uiDistDir: path.join(rootDir, "no-ui"),
      });
      cleanups.push(() => host.close());
      await run.ensureProject(LOCAL_OWNER, rootDir);
      const started = await host.manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: path.join(rootDir, "pipelines", "publish-note.pipeline.yaml"),
        task: path.join(rootDir, "tasks", "sample.task.yaml"),
        projectRoot: rootDir,
      });
      if (!started.ok) throw new Error(`start failed: ${started.reason}`);
      const runId = started.runId;
      await poll(async () => (await run.readRun(LOCAL_OWNER, runId)).status === "succeeded", "publish run");

      const cliOptions = { hostBaseUrl: host.url, ensureService: alreadyUp, probeHost: hostUp, cwd: rootDir };

      const shown = capture();
      expect(await runRunsCommand(["show", "--run", runId, "--json"], { ...cliOptions, io: shown.io })).toBe(0);
      const stage = JSON.parse(shown.logs.join("\n")).stages.find((item: { stage_id: string }) => item.stage_id === "publish-note");
      expect(stage.published_artifacts).toEqual([expect.objectContaining({ kind: "static.markdown", title: "Weekly note", version: 1 })]);

      const verified = capture();
      expect(
        await runRunsCommand(["verify", "--run", runId, "--stage", "publish-note", "--json"], { ...cliOptions, io: verified.io }),
      ).toBe(0);
      expect(JSON.parse(verified.logs.join("\n")).attempts.length).toBeGreaterThan(0);

      const waited = capture();
      expect(
        await runRunsCommand(["wait", "--run", runId, "--until", "terminal", "--json"], { ...cliOptions, io: waited.io }),
      ).toBe(0);
      expect(JSON.parse(waited.logs.join("\n"))).toMatchObject({ ok: true, reason: "already", run: { run_id: runId } });

      const listed = capture();
      expect(
        await runRunsCommand(["list", "--pipeline", "pipelines/publish-note.pipeline.yaml", "--json"], { ...cliOptions, io: listed.io }),
      ).toBe(0);
      expect(JSON.parse(listed.logs.join("\n")).runs.map((item: { run_id: string }) => item.run_id)).toEqual([runId]);
    });
  });

  it("refuses a Host of another home like sf run, instead of reading or publishing locally", async () => {
    const ensureCalls: number[] = [];
    const refuse = async (): Promise<EnsureGlobalServiceResult> => {
      ensureCalls.push(1);
      return { ok: false, reason: "port_occupied", message: "Another Stageflow Host with a different data directory is on port 1." };
    };
    const cliOptions = { hostBaseUrl: "http://127.0.0.1:9", ensureService: refuse, probeHost: async () => "other_home" as const };

    const waiting = capture();
    expect(await runRunsCommand(["waiting", "--json"], { ...cliOptions, io: waiting.io })).toBe(1);
    expect(JSON.parse(waiting.logs.join("\n"))).toMatchObject({ reason: "port_occupied" });

    const rootDir = await project();
    const note = path.join(rootDir, "note.md");
    await writeFile(note, "# other home");
    const published = capture();
    expect(
      await runArtifactCommand(
        ["publish", "--owner", "sales:summarize", "--id", "n", "--kind", "static.markdown", "--title", "N", "--file", note, "--json"],
        { ...cliOptions, cwd: rootDir, io: published.io },
      ),
    ).toBe(1);
    expect(JSON.parse(published.logs.join("\n"))).toMatchObject({ code: "artifact.store_unavailable" });
    expect(ensureCalls).toHaveLength(2);
    expect(await sqliteFiles(globalStageflowHome())).toEqual([]);
  });

  it("reads the local store when nothing listens on the Host port", async () => {
    const local = createRunStore({ rootDir: globalStageflowHome() });
    cleanups.push(async () => {
      await local.close();
      for (const file of await sqliteFiles(globalStageflowHome())) {
        await rm(path.join(globalStageflowHome(), file), { force: true });
      }
    });
    const ensureCalls: number[] = [];
    const listed = capture();
    expect(
      await runRunsCommand(["list", "--json"], {
        hostBaseUrl: "http://127.0.0.1:9",
        ensureService: async () => {
          ensureCalls.push(1);
          return { ok: true, alreadyRunning: true };
        },
        probeHost: async () => "unreachable",
        io: listed.io,
      }),
    ).toBe(0);
    expect(JSON.parse(listed.logs.join("\n"))).toEqual({ runs: [] });
    expect(ensureCalls).toEqual([]);
  });
});
