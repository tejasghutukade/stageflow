import { describe, expect, it, vi } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { resolveCliHelp, sameCliEntry } from "../src/cli.js";
import { runRunCommand } from "../src/cli/runCommand.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { RunManager } from "../src/runtime/runManager.js";
import type { StartRunResult } from "../src/runtime/runManager.js";
import type { PipelineRunResult } from "../src/runtime/pipelineRunner.js";
import { SAMPLE_TASK, SINGLE_PIPELINE, pipelinePath } from "./helpers/fixturePaths.js";
import { spawnTestGlobalService } from "./helpers/testGlobalService.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "src", "cli.ts");
const tsxCli = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const fixtures = path.join(root, "tests", "fixtures");
const sampleTask = SAMPLE_TASK;
const singlePipeline = SINGLE_PIPELINE;
const docsOnlyPipeline = pipelinePath("docs-only");
const brokenPipeline = path.join(fixtures, "manifest-catalog", "pipelines", "broken.pipeline.yaml");
const manifestCatalog = path.join(fixtures, "manifest-catalog");
const demoPipeline = path.join(manifestCatalog, "pipelines", "demo.pipeline.yaml");

function runCli(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, cli, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

describe("sameCliEntry", () => {
  it("treats .ts and missing .js siblings as the same entry", () => {
    const tsEntry = path.join(root, "src", "cli.ts");
    const jsSibling = path.join(root, "src", "cli.js");
    expect(sameCliEntry(tsEntry, jsSibling)).toBe(true);
    expect(sameCliEntry(jsSibling, tsEntry)).toBe(true);
  });
});

describe("CLI stub", { timeout: 15_000 }, () => {
  it("exits non-zero on missing args and prints usage", () => {
    const result = runCli([]);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Usage:/);
  });

  it("prints usage on --help and exits zero", () => {
    const result = runCli(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Usage:/);
    expect(result.stdout).toMatch(/sf ui/);
    expect(result.stdout).toMatch(/sf mcp/);
    expect(result.stdout).toMatch(/--mcp-stateless/);
    expect(result.stdout).toMatch(/--checkout/);
    expect(result.stdout).toMatch(/sf run[^\n]*--json/);
    expect(result.stdout).toMatch(/sf validate/);
    expect(result.stdout).toMatch(/sf init/);
    expect(result.stdout).toMatch(/sf graph/);
    expect(result.stdout).toMatch(/--pipeline <path>/);
    expect(result.stdout).toMatch(/--strict/);
    expect(result.stdout).toMatch(/--json/);
    expect(result.stdout).toMatch(/sf providers list/);
    expect(result.stdout).toMatch(/status/);
    expect(result.stdout).toMatch(/detect/);
    expect(result.stdout).toMatch(/source/);
    expect(result.stdout).toMatch(/login/);
    expect(result.stdout).toMatch(/logout/);
    expect(result.stdout).toMatch(/Stageflow \(sf\)/);
    expect(result.stdout).not.toMatch(/software-factory \(sf\)/);
    expect(result.stdout).toMatch(/Data under ~\/\.stageflow\/\./);
    expect(result.stdout).toMatch(/sf --version/);
    expect(result.stdout).toMatch(/sf -V/);
    expect(result.stdout).toMatch(/sf <command> --help/);
    expect(result.stdout).toMatch(/sf trigger/);
    expect(result.stdout).toMatch(/sf eval/);
    expect(result.stdout).toMatch(/sf agents/);
    expect(result.stdout).not.toMatch(/Manage saved browser logins/);
    expect(result.stdout).not.toMatch(/Agent evals:/);
    expect(result.stdout).toMatch(/sf runs list/);
    expect(result.stdout).toMatch(/sf runs show/);
    expect(result.stdout).toMatch(/sf runs waiting/);
    expect(result.stdout).toMatch(/sf runs wait/);
    expect(result.stdout).toMatch(/sf runs answer/);
    expect(result.stdout).toMatch(/sf runs retry/);
    expect(result.stdout).toMatch(/sf runs resume/);
    expect(result.stdout).toMatch(/sf runs abandon/);
    expect(result.stdout).toMatch(/sf runs rerun/);
    expect(result.stdout).not.toMatch(/\.software-factory/);
  });

  it("prints the overview on -h and exits zero", () => {
    const result = runCli(["-h"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Usage:/);
    expect(result.stdout).toMatch(/sf <command> --help/);
    expect(result.stdout).toMatch(/sf ui/);
    expect(result.stdout).toMatch(/sf run[^\n]*--json/);
    expect(result.stdout).toMatch(/sf validate/);
    expect(result.stdout).toMatch(/sf init/);
    expect(result.stdout).toMatch(/sf providers list/);
    expect(result.stdout).toMatch(/sf runs list/);
    expect(result.stdout).toMatch(/Stageflow \(sf\)/);
    expect(result.stdout).not.toMatch(/Manage saved browser logins/);
  });

  it("unknown command fails with the overview", () => {
    const result = runCli(["not-a-command"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/Unknown command: not-a-command/);
    expect(out).toMatch(/Usage:/);
    expect(out).toMatch(/sf <command> --help/);
    expect(out).toMatch(/sf ui/);
    expect(out).toMatch(/sf run[^\n]*--json/);
    expect(out).toMatch(/sf validate/);
    expect(out).toMatch(/sf init/);
    expect(out).toMatch(/sf providers list/);
    expect(out).toMatch(/sf runs list/);
    expect(out).not.toMatch(/Manage saved browser logins/);
  });

  it("routes --help to that command's usage", () => {
    const commands = [
      "init",
      "run",
      "run-stage",
      "validate",
      "doctor",
      "graph",
      "a2a",
      "migrate-yaml",
      "artifact",
      "envelope",
      "export-run",
      "debug-run",
      "backup",
      "restore",
      "export",
      "runs",
      "trigger",
      "publish",
      "eval",
      "agents",
      "providers",
      "skills",
      "browser",
      "ui",
      "mcp",
    ] as const;
    const overview = resolveCliHelp(["node", "sf", "--help"]);
    expect(overview).toEqual({
      text: expect.stringMatching(/sf <command> --help/),
      exitCode: 0,
    });
    expect(overview?.text).toMatch(/Data under ~\/\.stageflow\/\./);
    expect(overview?.text).not.toMatch(/Manage saved browser logins/);
    expect(resolveCliHelp(["node", "sf", "-h"])).toEqual(overview);
    expect(resolveCliHelp(["node", "sf"])).toEqual({
      text: overview?.text,
      exitCode: 1,
    });
    expect(resolveCliHelp(["node", "sf", "not-a-command"])).toBeUndefined();

    for (const command of commands) {
      const direct = resolveCliHelp(["node", "sf", command, "--help"]);
      const short = resolveCliHelp(["node", "sf", command, "-h"]);
      const nested = resolveCliHelp(["node", "sf", command, "sub", "--help"]);
      expect(direct?.exitCode, command).toBe(0);
      expect(direct?.text, command).toBe(short?.text);
      expect(direct?.text, command).toBe(nested?.text);
      expect(direct?.text, command).not.toMatch(/Data under ~\/\.stageflow\/\./);
      expect(direct?.text, command).not.toBe(overview?.text);
    }

    expect(resolveCliHelp(["node", "sf", "ui", "--help"])?.text).toMatch(/--no-open/);
    expect(resolveCliHelp(["node", "sf", "mcp", "-h"])?.text).toMatch(/--mcp-stateless/);
    expect(resolveCliHelp(["node", "sf", "mcp", "--help"])?.text).not.toMatch(/--no-open/);
    expect(resolveCliHelp(["node", "sf", "mcp", "--help"])?.text).not.toMatch(/sf ui/);
    expect(resolveCliHelp(["node", "sf", "run", "--task", "t.yaml", "--help"])?.text).toMatch(
      /sf run[^\n]*--json/,
    );
    expect(resolveCliHelp(["node", "sf", "a2a", "status", "--help"])?.text).toMatch(
      /sf a2a status/,
    );
    expect(resolveCliHelp(["node", "sf", "browser", "profiles", "--help"])?.text).toMatch(
      /Manage saved browser logins/,
    );
    expect(resolveCliHelp(["node", "sf", "validate", "--help"])?.text).toMatch(/manifest-all/);
    expect(resolveCliHelp(["node", "sf", "runs", "list", "--help"])?.text).toMatch(/sf runs answer/);
  });

  it("ui and mcp --help exit zero with only that command", { timeout: 30_000 }, () => {
    for (const args of [
      ["ui", "--help"],
      ["ui", "-h"],
      ["mcp", "--help"],
      ["mcp", "-h"],
    ]) {
      const result = runCli(args);
      const label = args.join(" ");
      expect(result.status, label).toBe(0);
      const out = result.stdout + result.stderr;
      expect(out, label).not.toMatch(/Data under ~\/\.stageflow\/\./);
      expect(out, label).not.toMatch(/sf providers list/);
      if (args[0] === "ui") {
        expect(out, label).toMatch(/sf ui \[--host/);
        expect(out, label).toMatch(/--no-open/);
      } else {
        expect(out, label).toMatch(/sf mcp \[--host/);
        expect(out, label).toMatch(/--mcp-stateless/);
        expect(out, label).not.toMatch(/--no-open/);
        expect(out, label).not.toMatch(/sf ui/);
      }
    }
  });

  it("runs with no subcommand exits non-zero with usage", () => {
    const result = runCli(["runs"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/sf runs list/);
    expect(out).toMatch(/sf runs answer/);
  });

  it("runs unknown subcommand exits non-zero with usage", () => {
    const result = runCli(["runs", "nope"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/Unknown runs subcommand: nope/);
    expect(out).toMatch(/sf runs list/);
    expect(out).not.toMatch(/stack|at Object|Error: /i);
  });

  it("runs --help prints runs usage and exits zero", () => {
    const result = runCli(["runs", "--help"]);
    expect(result.status).toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/sf runs list/);
    expect(out).toMatch(/sf runs show/);
    expect(out).toMatch(/sf runs waiting/);
    expect(out).toMatch(/sf runs wait/);
    expect(out).toMatch(/sf runs answer/);
    expect(out).toMatch(/sf runs retry/);
    expect(out).toMatch(/sf runs resume/);
    expect(out).toMatch(/sf runs abandon/);
    expect(out).toMatch(/sf runs rerun/);
  });

  it("rejects --checkout without a value", () => {
    const result = runCli(["run", "--task", "t.yaml", "--pipeline", "p", "--checkout"]);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Missing value for --checkout/);
  });

  it("providers with no subcommand exits non-zero with usage", () => {
    const result = runCli(["providers"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/sf providers list/);
    expect(out).toMatch(/login/);
    expect(out).toMatch(/logout/);
  });

  it("providers unknown subcommand exits non-zero", () => {
    const result = runCli(["providers", "nope"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/Unknown providers subcommand: nope/);
    expect(out).not.toMatch(/stack|at Object|Error: /i);
  });

  it("validate --help prints validate usage and exits zero", () => {
    const result = runCli(["validate", "--help"]);
    expect(result.status).toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/sf validate/);
    expect(out).toMatch(/--pipeline <path>/);
    expect(out).toMatch(/--task <path>/);
    expect(out).toMatch(/manifest-all|stageflow\.yaml/i);
    expect(out).not.toMatch(/name-or-path/);
    expect(out).toMatch(/--strict/);
    expect(out).toMatch(/--json/);
  });

  it("graph --help prints graph usage and exits zero", () => {
    const result = runCli(["graph", "--help"]);
    expect(result.status).toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/sf graph --pipeline/);
    expect(out).toMatch(/--json/);
  });

  it("validate --pipeline without value exits non-zero", () => {
    const result = runCli(["validate", "--pipeline"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/Missing value for --pipeline/);
    expect(out).not.toMatch(/stack|at Object|Error: /i);
  });

  it("validate unknown flag exits non-zero with usage", () => {
    const result = runCli(["validate", "--nope"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/Unknown flag: --nope/);
    expect(out).toMatch(/sf validate/);
    expect(out).not.toMatch(/stack|at Object|Error: /i);
  });

  it("run --help mentions --json and path-based pipeline", () => {
    const result = runCli(["run", "--help"]);
    expect(result.status).toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/sf run[^\n]*--json/);
    expect(out).toMatch(/--pipeline <path>/);
    expect(out).toMatch(/--repository/);
    expect(out).toMatch(/--ref/);
    expect(out).not.toMatch(/name-or-path/);
  });

  it("run unknown flag exits non-zero with usage", () => {
    const result = runCli(["run", "--nope"]);
    expect(result.status).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toMatch(/Unknown flag: --nope/);
    expect(out).toMatch(/sf run/);
    expect(out).not.toMatch(/stack|at Object|Error: /i);
  });

  it("sf --help and sf run --help mention CI identity flags", () => {
    const top = runCli(["--help"]);
    expect(top.status).toBe(0);
    expect(top.stdout).toMatch(/sf run[^\n]*--git-sha/);
    expect(top.stdout).toMatch(/sf run[^\n]*--ci-pr-url/);
    expect(top.stdout).toMatch(/sf run[^\n]*--ci-job-url/);

    const runHelp = runCli(["run", "--help"]);
    expect(runHelp.status).toBe(0);
    const out = runHelp.stdout + runHelp.stderr;
    expect(out).toMatch(/sf run[^\n]*--git-sha/);
    expect(out).toMatch(/sf run[^\n]*--ci-pr-url/);
    expect(out).toMatch(/sf run[^\n]*--ci-job-url/);
  });

  it("rejects --git-sha without a value", () => {
    const result = runCli([
      "run",
      "--task",
      "t.yaml",
      "--pipeline",
      "p",
      "--git-sha",
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Missing value for --git-sha/);
  });

  it("CI identity flags are known and are not Unknown flag", async () => {
    const startRun = vi.fn(async (): Promise<StartRunResult> => {
      const result: PipelineRunResult = {
        ok: true,
        outcome: "succeeded",
        runDir: "/tmp/runs/ok",
        runId: "run-ok",
      };
      return { ok: true, runId: result.runId, done: Promise.resolve(result) };
    });
    const stderr: string[] = [];
    const code = await runRunCommand(
      [
        "--task",
        sampleTask,
        "--pipeline",
        singlePipeline,
        "--git-sha",
        "deadbeef",
        "--ci-pr-url",
        "https://github.com/acme/repo/pull/1",
        "--ci-job-url",
        "https://github.com/acme/repo/actions/runs/9/job/8",
      ],
      {
        cwd: fixtures,
        io: {
          log: () => undefined,
          error: (line) => {
            stderr.push(line);
          },
        },
        startRun,
        env: {},
      },
    );
    expect(code).toBe(0);
    expect(stderr.join("\n")).not.toMatch(/Unknown flag/);
    expect(startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        gitSha: "deadbeef",
        ciPrUrl: "https://github.com/acme/repo/pull/1",
        ciJobUrl: "https://github.com/acme/repo/actions/runs/9/job/8",
      }),
    );
  });

  it("CLI startRun extras appear on readRunMeta after create", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-cli-ci-stamp-"));
    const store = createRunStore({ rootDir: storeRoot });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([
        {
          type: "emit",
          envelope: { status: "success", summary: "ok", artifacts: [] },
        },
      ]),
      store,
      cwd: fixtures,
      executionMode: "inprocess",
    });
    const stderr: string[] = [];
    const code = await runRunCommand(
      [
        "--task",
        sampleTask,
        "--pipeline",
        singlePipeline,
        "--git-sha",
        "deadbeef",
        "--ci-pr-url",
        "https://github.com/acme/repo/pull/42",
        "--ci-job-url",
        "https://github.com/acme/repo/actions/runs/99",
      ],
      {
        cwd: fixtures,
        io: {
          log: () => undefined,
          error: (line) => {
            stderr.push(line);
          },
        },
        startRun: (input) => manager.startRun({ ...input, owner: LOCAL_OWNER }),
        env: {},
      },
    );
    expect(code).toBe(0);
    expect(stderr.join("\n")).not.toMatch(/Unknown flag/);
    const listed = await store.listRuns(LOCAL_OWNER);
    expect(listed).toHaveLength(1);
    const meta = await store.readRunMeta(LOCAL_OWNER, listed[0]!.run_id);
    expect(meta.git_sha).toBe("deadbeef");
    expect(meta.ci_pr_url).toBe("https://github.com/acme/repo/pull/42");
    expect(meta.ci_job_url).toBe("https://github.com/acme/repo/actions/runs/99");
  });

  it("AE1: bare pipeline name fails with actionable error", async () => {
    // `sf run` now talks to the global service over HTTP, so this needs a
    // real (isolated, ephemeral-port) service already up as its own OS
    // process — auto-start against the real machine's ~/.stageflow:3847
    // would be both slow and unsafe here, and an in-process test server
    // would deadlock against this test's own spawnSync call below.
    const emptyDir = await mkdtemp(path.join(tmpdir(), "sf-cli-bare-pipeline-"));
    const isolatedHome = await mkdtemp(path.join(tmpdir(), "sf-cli-bare-pipeline-home-"));
    const service = await spawnTestGlobalService({ cwd: emptyDir, home: isolatedHome });
    try {
      const result = spawnSync(
        process.execPath,
        [tsxCli, cli, "run", "--task", sampleTask, "--pipeline", "single"],
        { cwd: emptyDir, encoding: "utf8", env: service.env },
      );
      expect(result.status).not.toBe(0);
      const out = result.stdout + result.stderr;
      expect(out).toMatch(/not found|filesystem path/i);
      expect(out).not.toMatch(/Pipeline succeeded/);
    } finally {
      await service.stop();
      await rm(isolatedHome, { recursive: true, force: true });
    }
  }, 60_000);
});
