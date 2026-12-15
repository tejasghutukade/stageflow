import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { runExportRunCommand } from "../src/cli/exportRunCommand.js";
import { RUNS_USAGE, runRunsCommand } from "../src/cli/runsCommand.js";
import { operatorPromptEvent } from "../src/hitl/qaTrail.js";
import { projectRun } from "../src/projection/projectRun.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import type { RunStatus, RunStore } from "../src/runstore/port.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { seedDiamondRun } from "./helpers/seedDiamondRun.js";
import { alreadyUp, startTestService } from "./helpers/testInProcessService.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      log: (line: string) => {
        stdout.push(line);
      },
      error: (line: string) => {
        stderr.push(line);
      },
    },
    combined() {
      return [...stdout, ...stderr].join("\n");
    },
  };
}

async function seedRun(
  projectRoot: string,
  options: {
    stageIds?: string[];
    runStatus?: RunStatus;
    envelopes?: Record<string, StageEnvelope>;
    completeStages?: boolean;
  } = {},
): Promise<{ runId: string; store: RunStore }> {
  const store = createRunStore({ rootDir: globalStageflowHome() });
  const stageIds = options.stageIds ?? ["stage-a", "stage-b"];
  const completeStages = options.completeStages ?? true;
  const created = await store.createRun({
    owner: LOCAL_OWNER,
    pipelineId: "test-pipeline",
    taskYaml: "id: a\ngoal: g\n",
    taskId: "a",
    pipelineDag: linearCompatDagSnapshot(stageIds),
  });

  for (const stageId of stageIds) {
    await store.ensureStageWorkspace(LOCAL_OWNER, created.runId, stageId);
    if (!completeStages && stageId !== stageIds[0]) {
      continue;
    }
    await store.createStageExecution(LOCAL_OWNER, created.runId, stageId);
    await store.appendStageEvent(LOCAL_OWNER, created.runId, stageId, { event: "started" });
    if (completeStages) {
      await store.appendStageEvent(LOCAL_OWNER, created.runId, stageId, { event: "succeeded" });
    }
    const envelope = options.envelopes?.[stageId];
    if (envelope) {
      await store.writeEnvelope(LOCAL_OWNER, created.runId, stageId, envelope);
    }
  }

  const runStatus = options.runStatus ?? "succeeded";
  if (runStatus !== "created") {
    await store.updateRunStatus(LOCAL_OWNER, created.runId, runStatus);
  }

  return { runId: created.runId, store };
}

describe("runRunsCommand inspect/wait", () => {
  const previousHome = process.env.HOME;

  beforeEach(async () => {
    process.env.HOME = await mkdtemp(path.join(tmpdir(), "sf-runs-home-"));
  });

  afterEach(() => {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  });

  it("list --json seeded ids match listRuns", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-list-"));
    const { runId, store } = await seedRun(projectRoot);
    const cap = captureIo();
    const code = await runRunsCommand(["list", "--json"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const listed = await store.listRuns(LOCAL_OWNER);
    const parsed = JSON.parse(cap.stdout.join("\n")) as { runs: unknown };
    expect(parsed.runs).toEqual(listed);
    expect(listed.map((r) => r.run_id)).toContain(runId);
  });

  it("list without --json names the pipeline and the run", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-list-human-"));
    const { runId, store } = await seedRun(projectRoot);
    const cap = captureIo();
    const code = await runRunsCommand(["list"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const text = cap.stdout.join("\n");
    expect(text).toContain("● succeeded");
    expect(text).toContain("test-pipeline");
    expect(text).toContain(runId);
    expect(text).not.toBe(`${runId}\tsucceeded`);
  });

  it("show --json on a running run returns projectRun", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-show-"));
    const { runId, store } = await seedRun(projectRoot, {
      completeStages: false,
      runStatus: "running",
    });
    const cap = captureIo();
    const code = await runRunsCommand(["show", "--run", runId, "--json"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const detail = await store.readRun(LOCAL_OWNER, runId);
    expect(detail.status).toBe("running");
    const parsed = JSON.parse(cap.stdout.join("\n"));
    expect(parsed).toEqual(projectRun(detail));
  });

  it("show without --json prints the run timeline", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-show-human-"));
    const { runId, store } = await seedRun(projectRoot);
    const cap = captureIo();
    const code = await runRunsCommand(["show", "--run", runId], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const text = cap.stdout.join("\n");
    expect(text).toContain(runId);
    expect(text).toContain("● succeeded");
    expect(text).toContain("pipeline  test-pipeline");
    expect(text).toContain("stage-a");
    expect(text).toContain("stage-b");
    expect(text).toContain(`/#/runs/${encodeURIComponent(runId)}`);
    expect(text).not.toBe(`${runId}\tsucceeded`);
    expect(cap.stderr.join("\n")).toBe("");
  });

  it("show --json diamond pipeline_track has both inbound synthesize edges", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-show-diamond-"));
    const store = createRunStore({ rootDir: projectRoot });
    const { runId } = await seedDiamondRun(store, "diamond-fan-in", {
      clarify: "succeeded",
      research: "succeeded",
      validation: "pending",
      synthesize: "pending",
    }, "running");
    const cap = captureIo();
    const code = await runRunsCommand(["show", "--run", runId, "--json"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      pipeline_track: { edges: Array<{ from: string; to: string }> };
    };
    expect(parsed.pipeline_track.edges.filter((e) => e.to === "synthesize")).toEqual([
      { from: "research", to: "synthesize" },
      { from: "validation", to: "synthesize" },
    ]);
  });

  it("show --json accepted-failure success projects succeeded", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-show-accepted-"));
    const store = createRunStore({ rootDir: projectRoot });
    const { runId } = await seedDiamondRun(
      store,
      "diamond-fan-in-accepted",
      {
        clarify: "succeeded",
        research: "failed",
        validation: "succeeded",
        synthesize: "succeeded",
      },
      "succeeded",
    );
    const cap = captureIo();
    const code = await runRunsCommand(["show", "--run", runId, "--json"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join("\n")) as { status: string };
    expect(parsed.status).toBe("succeeded");
  });

  it("verify prints one stage's completion-check history", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-verify-"));
    const { runId, store } = await seedRun(projectRoot, { stageIds: ["stage-a"] });
    await store.upsertVerificationCheckResult(LOCAL_OWNER, runId, "stage-a", {
      check_id: "tests",
      check_type: "command",
      status: "passed",
      evidence: { kind: "command", exit_code: 0 },
    });

    const cap = captureIo();
    const code = await runRunsCommand(
      ["verify", "--run", runId, "--stage", "stage-a", "--json"],
      { projectRoot, store, io: cap.io },
    );

    expect(code).toBe(0);
    expect(JSON.parse(cap.stdout.join("\n"))).toEqual(
      expect.objectContaining({
        run_id: runId,
        stage_id: "stage-a",
        attempts: [
          expect.objectContaining({
            attempt: 1,
            checks: [expect.objectContaining({ check_id: "tests", status: "passed" })],
          }),
        ],
      }),
    );
  });

  it("recover --stop records a terminal manual-recovery decision", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-recover-stop-"));
    const store = createRunStore({ rootDir: projectRoot });
    const dag = linearCompatDagSnapshot(["verify"]);
    dag.nodes[0]!.completion = {
      mode: "all",
      checks: [{ id: "tests", type: "command", run: "npm test" }],
    };
    dag.nodes[0]!.recovery = {
      mode: "manual",
      retry_safety: "idempotent",
      include_failed_checks: true,
    };
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "verified",
      taskYaml: "id: t\ngoal: g\n",
      pipelineDag: dag,
    });
    await store.createStageExecution(LOCAL_OWNER, created.runId, "verify");
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", {
      event: "failed",
      reason: "Completion verification failed: tests",
    });
    await store.updateStageExecution(LOCAL_OWNER, created.runId, "verify", 1, {
      status: "failed",
      verification_outcome: "failed",
    });
    await store.updateRunStatus(LOCAL_OWNER, created.runId, "failed");

    const service = await startTestService(store, scriptedFakeAgent([]), projectRoot);
    try {
      const cap = captureIo();
      const code = await runRunsCommand(
        ["recover", "--run", created.runId, "--stage", "verify", "--stop", "--json"],
        {
          store,
          io: cap.io,
          hostBaseUrl: service.baseUrl,
          ensureService: alreadyUp,
        },
      );

      expect(code).toBe(0);
      expect(JSON.parse(cap.stdout.join("\n"))).toEqual({
        ok: true,
        runId: created.runId,
        stageId: "verify",
      });
    } finally {
      await service.stop();
    }
  });

  it("waiting --json includes pending_prompt for a parked stage", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-waiting-"));
    const store = createRunStore({ rootDir: projectRoot });
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "test-pipeline",
      taskYaml: "id: a\ngoal: g\n",
      taskId: "a",
      pipelineDag: linearCompatDagSnapshot(["clarify"]),
    });
    const prompt: AskOperatorPrompt = {
      kind: "free_text",
      id: "prompt-1",
      message: "Module name?",
    };
    await store.ensureStageWorkspace(LOCAL_OWNER, created.runId, "clarify");
    await store.createStageExecution(LOCAL_OWNER, created.runId, "clarify");
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "clarify", { event: "started" });
    await store.appendStageEvent(
      LOCAL_OWNER,
      created.runId,
      "clarify",
      operatorPromptEvent(prompt),
    );
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "clarify", {
      event: "waiting_for_input",
    });
    await store.updateRunStatus(LOCAL_OWNER, created.runId, "running");

    const cap = captureIo();
    const code = await runRunsCommand(["waiting", "--json"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      waiting: Array<Record<string, unknown>>;
    };
    expect(parsed.waiting).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: created.runId,
          stageId: "clarify",
          pending_prompt: prompt,
        }),
      ]),
    );
    const meta = await store.readRunMeta(LOCAL_OWNER, created.runId);
    expect(meta.status).toBe("running");
  });

  it("wait --until terminal on already-failed run is reason already, exit 0", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-wait-alr-"));
    const { runId, store } = await seedRun(projectRoot, {
      runStatus: "failed",
    });
    const cap = captureIo();
    const code = await runRunsCommand(
      ["wait", "--run", runId, "--until", "terminal", "--json"],
      { projectRoot, store, io: cap.io },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      ok: boolean;
      reason: string;
      until: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.reason).toBe("already");
    expect(parsed.until).toBe("terminal");
  });

  it("wait --timeout-ms 1000 on a running run times out with exit 0", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-wait-to-"));
    const { runId, store } = await seedRun(projectRoot, {
      completeStages: false,
      runStatus: "running",
    });
    const before = await store.readRun(LOCAL_OWNER, runId);
    const cap = captureIo();
    const code = await runRunsCommand(
      ["wait", "--run", runId, "--timeout-ms", "1000", "--json"],
      { projectRoot, store, io: cap.io },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      ok: boolean;
      reason: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.reason).toBe("timeout");
    const after = await store.readRun(LOCAL_OWNER, runId);
    expect(after.status).toBe(before.status);
  });

  it("list --status waiting exits 1 and mentions sf runs waiting", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-stat-w-"));
    const { store } = await seedRun(projectRoot);
    const cap = captureIo();
    const code = await runRunsCommand(["list", "--status", "waiting"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(1);
    expect(cap.stderr.join("\n")).toMatch(/sf runs waiting/);
    expect(cap.stdout.join("\n")).toBe("");
  });

  it("show unknown runId exits 1 with human stderr and no stack", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-unk-"));
    const store = createRunStore({ rootDir: projectRoot });
    const cap = captureIo();
    const code = await runRunsCommand(["show", "--run", "no-such-run"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(1);
    const err = cap.stderr.join("\n");
    expect(err).toMatch(/not found/i);
    expect(err).not.toMatch(/stack|at Object|    at /);
  });

  it("show --json on an unknown run prints the JSON error shape", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-unk-json-"));
    const store = createRunStore({ rootDir: projectRoot });
    const cap = captureIo();
    const code = await runRunsCommand(["show", "--run", "no-such-run", "--json"], {
      projectRoot,
      store,
      io: cap.io,
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(cap.stdout.join("\n")) as { error: string; status?: number };
    expect(parsed.error).toMatch(/not found/i);
    expect(parsed.status).toBe(404);
    expect(cap.stderr.join("\n")).toBe("");
  });

  it("wait --timeout-ms 0 returns clamp error from waitRun", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-clamp-"));
    const { runId, store } = await seedRun(projectRoot);
    const cap = captureIo();
    const code = await runRunsCommand(
      ["wait", "--run", runId, "--timeout-ms", "0", "--json"],
      { projectRoot, store, io: cap.io },
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      error: string;
      status?: number;
    };
    expect(parsed.error).toMatch(/timeout_ms must be in \(0, 240000]/);
    expect(parsed.status).toBe(400);
  });

  it("wait aborted via waitSignal exits 130 and leaves run unchanged", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-abort-"));
    const { runId, store } = await seedRun(projectRoot, {
      completeStages: false,
      runStatus: "running",
    });
    const before = await store.readRun(LOCAL_OWNER, runId);
    const controller = new AbortController();
    controller.abort();
    const cap = captureIo();
    const code = await runRunsCommand(
      ["wait", "--run", runId, "--timeout-ms", "5000", "--json"],
      {
        projectRoot,
        store,
        io: cap.io,
        waitSignal: controller.signal,
      },
    );
    expect(code).toBe(130);
    const parsed = JSON.parse(cap.stdout.join("\n")) as {
      error: string;
      code: string;
    };
    expect(parsed.error).toMatch(/abort/i);
    expect(parsed.code).toBe("aborted");
    const after = await store.readRun(LOCAL_OWNER, runId);
    expect(after.status).toBe(before.status);
  });

  it("export-run accepts the in-progress id that show accepts", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "sf-runs-export-"));
    const { runId, store } = await seedRun(projectRoot, {
      completeStages: false,
      runStatus: "running",
    });
    const showCap = captureIo();
    const showCode = await runRunsCommand(["show", "--run", runId, "--json"], {
      projectRoot,
      store,
      io: showCap.io,
    });
    expect(showCode).toBe(0);
    expect(JSON.parse(showCap.stdout.join("\n")).status).toBe("running");

    const exportCap = captureIo();
    const exportCode = await runExportRunCommand(["--run", runId], {
      cwd: projectRoot,
      projectRoot,
      io: exportCap.io,
    });
    expect(exportCode).toBe(0);
    expect(exportCap.stderr.join("\n")).not.toMatch(/run is not complete/);
    const exported = JSON.parse(exportCap.stdout.join("\n")) as {
      status: string;
      run_manifest: unknown;
    };
    expect(exported.status).toBe("running");
    expect(exported).toHaveProperty("run_manifest");
  });

  it("unknown subcommand prints USAGE and exits 1", async () => {
    const cap = captureIo();
    const code = await runRunsCommand(["nope"], { io: cap.io });
    expect(code).toBe(1);
    expect(cap.stderr.join("\n")).toContain("Unknown runs subcommand: nope");
    expect(cap.stderr.join("\n")).toContain(RUNS_USAGE);
  });

  it("--help prints USAGE on stderr and exits 0", async () => {
    const cap = captureIo();
    const code = await runRunsCommand(["--help"], { io: cap.io });
    expect(code).toBe(0);
    expect(cap.stderr.join("\n")).toBe(RUNS_USAGE);
    expect(cap.stdout).toEqual([]);
  });

  it("unknown flag is human stderr plus USAGE even with --json", async () => {
    const cap = captureIo();
    const code = await runRunsCommand(["list", "--nope", "--json"], {
      io: cap.io,
    });
    expect(code).toBe(1);
    expect(cap.stderr.join("\n")).toMatch(/Unknown flag: --nope/);
    expect(cap.stderr.join("\n")).toContain(RUNS_USAGE);
    expect(cap.stdout.join("\n")).not.toMatch(/\{/);
  });
});
