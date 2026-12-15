import { mkdir, symlink, writeFile, readFile, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import type { StageRunInput } from "../src/agent/port.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { FunctionService } from "../src/functions/service.js";
import { SqliteFunctionStore } from "../src/runstore/sqlite/functionStore.js";
import {
  runCompletionContract,
  type CheckoutCapability,
  type CompletionCheckRunnerInput,
  type GateDecisionProvider,
} from "../src/runtime/completionCheckRunner.js";
import { verifyCommandExecutor } from "../src/runtime/verifiedStageExecution.js";
import { createContainerToolExecutor } from "../src/toolExecutor/container.js";
import { toolExecTimeoutError, type ToolExecutor } from "../src/toolExecutor/types.js";
import { runPipeline } from "../src/runtime/pipelineRunner.js";
import { createRunStore, sqliteConnectionFromStore } from "../src/runstore/createStore.js";
import type { CompletionContract } from "../src/types/completion.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const before = { entries: [{ path: "src/app.ts", fingerprint: "before" }] };

function envelope(payload?: Record<string, unknown>): StageEnvelope {
  return {
    status: "success",
    summary: "finished",
    artifacts: [],
    ...(payload !== undefined ? { payload } : {}),
  };
}

type CommandCall = { command: string; cwd?: string; timeoutMs?: number };

function fakeCommand(
  root: string,
  result: { exit_code: number; stdout?: string; stderr?: string } | { throws: Error },
): ToolExecutor & { calls: CommandCall[] } {
  const calls: CommandCall[] = [];
  const unused = () => Promise.reject(new Error("not used"));
  return {
    kind: "host",
    workspace: { owner: LOCAL_OWNER, id: "test", root },
    calls,
    async exec({ command, cwd, timeoutMs }) {
      calls.push({ command, ...(cwd !== undefined ? { cwd } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      if ("throws" in result) throw result.throws;
      return { exitCode: result.exit_code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
    spawn: () => {
      throw new Error("not used");
    },
    readFile: unused,
    writeFile: unused,
    mkdir: unused,
    access: unused,
  };
}

function fakeCheckout(changes: Awaited<ReturnType<CheckoutCapability["changesSince"]>>): CheckoutCapability {
  return {
    async capture() {
      return before;
    },
    async changesSince(snapshot) {
      expect(snapshot).toEqual(before);
      return changes;
    },
  };
}

function fakeGates(decisions: Awaited<ReturnType<GateDecisionProvider["listDecisions"]>>): GateDecisionProvider {
  return {
    async listDecisions() {
      return decisions;
    },
  };
}

const completeContract: CompletionContract = {
  mode: "all",
  checks: [
    { id: "tests", type: "command", run: "npm test", cwd: "project", timeout_ms: 1000 },
    { id: "report", type: "artifact", path: "implementation-report.md", nonempty: true },
    { id: "handoff", type: "payload_schema" },
    { id: "approval", type: "gate", kind: "confirm" },
    { id: "changes", type: "checkout_changes", path_fields: ["changed_files"] },
    { id: "self-review", type: "checklist", items: ["Tests pass", "No unrelated changes"] },
  ],
};

describe("runCompletionContract", () => {
  it("runs every supported check and records normalized evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-completion-runner-"));
    const artifactsDir = path.join(root, "artifacts");
    await mkdir(artifactsDir);
    await writeFile(path.join(artifactsDir, "implementation-report.md"), "Implemented safely.\n");
    const command = fakeCommand(root, { exit_code: 0, stdout: "all green\n" });

    const outcome = await runCompletionContract({
      contract: completeContract,
      envelope: envelope({ changed_files: ["src/app.ts"] }),
      payloadSchema: {
        type: "object",
        properties: {
          changed_files: { type: "array", items: { type: "string" } },
        },
        required: ["changed_files"],
      },
      artifactsDir,
      commandExecutor: command,
      gates: fakeGates([{ kind: "confirm", status: "accepted", prompt_id: "z" }]),
      checkoutBefore: before,
      checkout: fakeCheckout([{ path: "src/app.ts", status: "modified" }]),
      checklistAttestations: [
        { check_id: "self-review", items: ["No unrelated changes", "Tests pass"] },
      ],
    });

    expect(outcome).toMatchObject({ outcome: "passed", failed_check_ids: [] });
    expect(outcome.checks.map((check) => check.outcome)).toEqual([
      "passed", "passed", "passed", "passed", "passed", "passed",
    ]);
    expect(command.calls).toEqual([
      { command: "npm test", cwd: path.join(root, "project"), timeoutMs: 1000 },
    ]);
    expect(outcome.checks[0]?.evidence).toMatchObject({
      kind: "command", exit_code: 0, stdout: "all green\n",
    });
    expect(outcome.checks[1]?.evidence).toMatchObject({
      kind: "artifact", exists: true, file_type: "file", size_bytes: 20,
    });
    expect(outcome.checks[1]?.evidence).toHaveProperty("sha256");
    expect(outcome.checks[4]?.evidence).toMatchObject({
      kind: "checkout_changes",
      claimed_paths: ["src/app.ts"],
      changes: [{ path: "src/app.ts", status: "modified" }],
    });
    expect(outcome.checks[5]?.evidence).toMatchObject({
      kind: "checklist",
      expected_items: ["No unrelated changes", "Tests pass"],
      missing_items: [],
      unexpected_items: [],
    });
  });

  it("names claimed paths that did not change and the baseline they are judged against", async () => {
    const artifactsDir = await mkdtemp(path.join(tmpdir(), "sf-completion-unchanged-"));
    const outcome = await runCompletionContract({
      contract: {
        checks: [{ id: "changes", type: "checkout_changes", path_fields: ["changed_files"] }],
      } as CompletionContract,
      envelope: envelope({ changed_files: ["src/app.ts", "src/stale.ts"] }),
      artifactsDir,
      gates: fakeGates([]),
      checkoutBefore: before,
      checkout: fakeCheckout([{ path: "src/app.ts", status: "modified" }]),
      checkoutBaselineLabel: "stage implement first started (attempt 1)",
    });

    expect(outcome.checks[0]?.message).toContain(
      "claimed but unchanged since stage implement first started (attempt 1): src/stale.ts",
    );
  });

  it("runs later checks after failures so repair receives every failure", async () => {
    const artifactsDir = await mkdtemp(path.join(tmpdir(), "sf-completion-fail-"));
    const command = fakeCommand(artifactsDir, { exit_code: 1, stderr: "test failed" });

    const outcome = await runCompletionContract({
      contract: completeContract,
      envelope: envelope({ changed_files: ["src/claimed.ts"] }),
      payloadSchema: {
        type: "object",
        properties: { changed_files: { type: "string" } },
        required: ["changed_files"],
      },
      artifactsDir,
      commandExecutor: command,
      gates: fakeGates([{ kind: "confirm", status: "rejected", prompt_id: "a" }]),
      checkoutBefore: before,
      checkout: fakeCheckout([{ path: "src/actual.ts", status: "modified" }]),
      checklistAttestations: [{ check_id: "self-review", items: ["Tests pass"] }],
    });

    expect(outcome).toMatchObject({
      outcome: "failed",
      failed_check_ids: ["tests", "report", "handoff", "approval", "changes", "self-review"],
    });
    expect(command.calls).toHaveLength(1);
    expect(outcome.checks[0]).toMatchObject({ outcome: "failed", message: "command exited with code 1" });
    expect(outcome.checks[1]).toMatchObject({ outcome: "failed", message: "artifact is missing" });
    expect(outcome.checks[2]).toMatchObject({ outcome: "failed" });
    expect(outcome.checks[3]).toMatchObject({ outcome: "failed", message: "no accepted confirm gate decision" });
    expect(outcome.checks[4]?.evidence).toMatchObject({
      missing_claimed_paths: ["src/claimed.ts"],
      unclaimed_changed_paths: ["src/actual.ts"],
    });
    expect(outcome.checks[5]?.evidence).toMatchObject({
      missing_items: ["No unrelated changes"],
    });
  });

  it("after-phase artifact with nonempty fails on an empty file", async () => {
    const artifactsDir = await mkdtemp(path.join(tmpdir(), "sf-completion-empty-"));
    await writeFile(path.join(artifactsDir, "report.md"), "");
    const outcome = await runCompletionContract({
      contract: {
        mode: "all",
        checks: [{ id: "report", type: "artifact", path: "report.md", nonempty: true }],
      },
      envelope: envelope(),
      artifactsDir,
    });
    expect(outcome).toMatchObject({
      outcome: "failed",
      failed_check_ids: ["report"],
    });
    expect(outcome.checks[0]).toMatchObject({
      outcome: "failed",
      message: "artifact is empty",
    });
  });

  it("rejects symlink artifacts, including symlinked parent directories, and reports missing runtime capabilities as errors", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-completion-links-"));
    const artifactsDir = path.join(root, "artifacts");
    await mkdir(artifactsDir);
    await writeFile(path.join(root, "outside.txt"), "outside");
    await symlink(path.join(root, "outside.txt"), path.join(artifactsDir, "report.md"));

    const outcome = await runCompletionContract({
      contract: {
        mode: "all",
        checks: [
          { id: "report", type: "artifact", path: "report.md" },
          { id: "command", type: "command", run: "true" },
          { id: "gate", type: "gate", kind: "confirm" },
          { id: "checkout", type: "checkout_changes" },
        ],
      },
      envelope: envelope(),
      artifactsDir,
    });

    expect(outcome.checks.map((check) => check.outcome)).toEqual(["failed", "error", "error", "error"]);
    expect(outcome.checks[0]?.evidence).toMatchObject({ file_type: "symlink" });

    await mkdir(path.join(root, "outside"));
    await writeFile(path.join(root, "outside", "nested.md"), "outside");
    await symlink(path.join(root, "outside"), path.join(artifactsDir, "linked"));
    const nested = await runCompletionContract({
      contract: { mode: "all", checks: [{ id: "nested", type: "artifact", path: "linked/nested.md" }] },
      envelope: envelope(),
      artifactsDir,
    });
    expect(nested.checks[0]?.evidence).toMatchObject({ file_type: "symlink" });
  });
});

const FUNCTION_FIXTURE = path.resolve("tests/fixtures/pipelines/function-verify.pipeline.yaml");

function functionContract(ids: string[]): CompletionContract {
  return {
    mode: "all",
    checks: ids.map((id) => ({ id, type: "function" as const, function: "score", grants: [] })),
  };
}

function functionRunnerInput(
  contract: CompletionContract,
  functions: CompletionCheckRunnerInput["functions"],
  revision: (functionId: string) => number | undefined = () => 1,
): CompletionCheckRunnerInput {
  return {
    contract,
    envelope: envelope(),
    artifactsDir: "/tmp/unused",
    functions,
    functionRevision: revision,
  };
}

describe("function verification checks", () => {
  it("records passed false, a thrown error, and an extra field as distinct rows", async () => {
    const artifactsDir = await mkdtemp(path.join(tmpdir(), "sf-fn-rows-"));
    const seen: string[] = [];
    const responses = [
      { ok: true, value: { passed: false, message: "low", details: { score: 1 } }, revision: 1 },
      { ok: false, code: "exception", message: "Error: boom", revision: 1 },
      { ok: false, code: "timeout", message: "function timed out", revision: 1 },
      { ok: true, value: { passed: true, extra: 1 }, revision: 1 },
    ];
    const outcome = await runCompletionContract({
      ...functionRunnerInput(functionContract(["low", "boom", "slow", "extra"]), {
        async invoke(request) {
          seen.push(request.checkId);
          const next = responses[seen.length - 1];
          if (!next) throw new Error("unexpected function check");
          return next;
        },
      }),
      artifactsDir,
    });
    expect(seen).toEqual(["low", "boom", "slow", "extra"]);
    expect(outcome.checks.map((check) => check.outcome)).toEqual(["failed", "error", "error", "error"]);
    expect(outcome.checks[0]).toMatchObject({
      outcome: "failed",
      message: "low",
      evidence: { kind: "function", function_id: "score", revision: 1, passed: false, details: { score: 1 } },
    });
    expect(outcome.checks[0]?.evidence).not.toHaveProperty("code");
    expect(outcome.checks[1]).toMatchObject({
      outcome: "error",
      evidence: { kind: "function", code: "exception", revision: 1 },
    });
    expect(outcome.checks[2]).toMatchObject({
      outcome: "error",
      evidence: { kind: "function", code: "timeout", revision: 1 },
    });
    expect(outcome.checks[3]).toMatchObject({
      outcome: "error",
      message: expect.stringMatching(/extra/),
      evidence: { kind: "function", code: "invalid_output", revision: 1 },
    });
  });

  it("collects both failing after-phase function checks", async () => {
    const calls: string[] = [];
    const outcome = await runCompletionContract(
      functionRunnerInput(functionContract(["first", "second"]), {
        async invoke(request) {
          calls.push(`${request.checkId}:${request.revision}`);
          return {
            ok: true,
            value: { passed: false, message: request.checkId },
            revision: request.revision,
          };
        },
      }, () => 7),
    );
    expect(calls).toEqual(["first:7", "second:7"]);
    expect(outcome.failed_check_ids).toEqual(["first", "second"]);
    expect(outcome.checks.map((check) => check.message)).toEqual(["first", "second"]);
  });

  it("does not call the function invoker when the contract has no function field", async () => {
    const artifactsDir = await mkdtemp(path.join(tmpdir(), "sf-fn-absent-"));
    await writeFile(path.join(artifactsDir, "implementation-report.md"), "Implemented safely.\n");
    let calls = 0;
    const outcome = await runCompletionContract({
      ...functionRunnerInput(completeContract, {
        async invoke() {
          calls += 1;
          return { ok: false, code: "exception", message: "should not run", revision: null };
        },
      }),
      artifactsDir,
      commandExecutor: fakeCommand(artifactsDir, { exit_code: 0, stdout: "all green\n" }),
      gates: fakeGates([{ kind: "confirm", status: "accepted", prompt_id: "z" }]),
      checkoutBefore: before,
      checkout: fakeCheckout([{ path: "src/app.ts", status: "modified" }]),
      checklistAttestations: [
        { check_id: "self-review", items: ["No unrelated changes", "Tests pass"] },
      ],
      envelope: envelope({ changed_files: ["src/app.ts"] }),
      payloadSchema: {
        type: "object",
        properties: { changed_files: { type: "array", items: { type: "string" } } },
        required: ["changed_files"],
      },
    });
    expect(calls).toBe(0);
    expect(outcome.outcome).toBe("passed");
  });

  it("stops after a cancelled function check without adding the rest", async () => {
    const calls: string[] = [];
    const outcome = await runCompletionContract(
      functionRunnerInput(functionContract(["first", "second"]), {
        async invoke(request) {
          calls.push(request.checkId);
          return { ok: false, code: "cancelled", message: "cancelled", revision: request.revision };
        },
      }),
    );
    expect(calls).toEqual(["first"]);
    expect(outcome.checks.map((check) => check.check_id)).toEqual(["first"]);
    expect(outcome.checks[0]?.evidence).toMatchObject({ code: "cancelled" });
  });

  it("uses the pinned revision and does not ask for a newer one", async () => {
    const revisions: Array<number | undefined> = [];
    await runCompletionContract(
      functionRunnerInput(
        functionContract(["score"]),
        {
          async invoke(request) {
            revisions.push(request.revision);
            return { ok: true, value: { passed: true }, revision: request.revision };
          },
        },
        (functionId) => (functionId === "score" ? 1 : undefined),
      ),
    );
    expect(revisions).toEqual([1]);
  });
});

describe("function-verify fixture", () => {
  const failSource = "export default function execute() {\n  return { passed: false, message: \"low\" };\n}\n";
  const passSource = "export default function execute() {\n  return { passed: true };\n}\n";

  async function projectWithScore() {
    const root = await mkdtemp(path.join(tmpdir(), "sf-fn-verify-run-"));
    const store = createRunStore({ rootDir: root });
    const db = sqliteConnectionFromStore(store);
    if (!db) throw new Error("run store has no connection");
    const service = new FunctionService({ store: new SqliteFunctionStore(db) });
    const definition = {
      id: "score",
      name: "Score",
      kind: "verification",
      source: failSource,
      capabilities: [{ id: "report", type: "file", root: "artifacts", path: "report.json", access: "read" }],
      bindings: [],
    };
    await service.create(root, definition, { source: "file" });
    return { root, store, service, definition };
  }

  it("a failure envelope records no function check and does not open the next stage", async () => {
    const { root, store } = await projectWithScore();
    const base = scriptedFakeAgent([
      { type: "emit", envelope: { status: "failure", summary: "blocked", artifacts: [] } },
      { type: "emit", envelope: { status: "success", summary: "should not run", artifacts: [] } },
    ]);
    const opened: string[] = [];
    const agent = {
      openStage(input: StageRunInput) {
        opened.push(input.stage.id);
        return base.openStage(input);
      },
      runStage(input: StageRunInput) {
        return base.runStage(input);
      },
    };
    const result = await runPipeline({
      owner: LOCAL_OWNER,
      agent,
      store,
      taskYaml: "id: t\ngoal: g\n",
      pipeline: FUNCTION_FIXTURE,
      cwd: root,
      projectRoot: root,
      executionMode: "inprocess",
    });
    expect(result.ok).toBe(false);
    expect(opened).toEqual(["check"]);
    await expect(store.listVerificationCheckResults(LOCAL_OWNER, result.runId, "check")).resolves.toEqual([]);
  });

  it("an after-phase failure stops at the repair attempt limit and keeps the pinned revision", async () => {
    const { root, store, service, definition } = await projectWithScore();
    const base = scriptedFakeAgent([
      { type: "emit", envelope: { status: "success", summary: "candidate one", artifacts: [] } },
      { type: "emit", envelope: { status: "success", summary: "candidate two", artifacts: [] } },
      { type: "emit", envelope: { status: "success", summary: "should not run", artifacts: [] } },
    ]);
    const opened: string[] = [];
    let edited = false;
    const agent = {
      openStage(input: StageRunInput) {
        opened.push(input.stage.id);
        const handle = base.openStage(input);
        const next = handle.next.bind(handle);
        handle.next = async () => {
          if (!edited && input.stage.id === "check") {
            edited = true;
            const saved = await service.save(
              root,
              "score",
              { baseRevision: 1, definition: { ...definition, source: passSource } },
              { source: "file" },
            );
            expect(saved.revision).toBe(2);
          }
          return next();
        };
        return handle;
      },
      runStage(input: StageRunInput) {
        return base.runStage(input);
      },
    };
    const result = await runPipeline({
      owner: LOCAL_OWNER,
      agent,
      store,
      taskYaml: "id: t\ngoal: g\n",
      pipeline: FUNCTION_FIXTURE,
      cwd: root,
      projectRoot: root,
      executionMode: "inprocess",
    });
    expect(result).toMatchObject({
      ok: false,
      outcome: "failed",
      reason: "Completion verification failed: score",
    });
    expect(opened).toEqual(["check", "check"]);
    await expect(store.countStageAttempts(LOCAL_OWNER, result.runId, "check")).resolves.toBe(2);
    const first = await store.listVerificationCheckResults(LOCAL_OWNER, result.runId, "check", 1);
    const second = await store.listVerificationCheckResults(LOCAL_OWNER, result.runId, "check", 2);
    expect(first).toMatchObject([{ check_id: "score", status: "failed", evidence: { revision: 1 } }]);
    expect(second).toMatchObject([{ check_id: "score", status: "failed", evidence: { revision: 1 } }]);
    expect(await service.getPin(root, "run", result.runId, "score")).toMatchObject({ revision: 1 });
  });
});

function commandContract(run: string, extra: { cwd?: string; timeout_ms?: number } = {}): CompletionContract {
  return { mode: "all", checks: [{ id: "cmd", type: "command", run, ...extra }] };
}

describe.skipIf(process.platform === "win32")("command checks on the Host executor", () => {
  it("kills verify descendants and reports a timeout when the command exceeds timeout_ms", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-verify-timeout-"));
    const pidFile = path.join(root, "grandchild.pid");
    const fixture = fileURLToPath(
      new URL("./fixtures/verifyHangWithGrandchild.mjs", import.meta.url),
    );
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)}`;
    const runPromise = runCompletionContract({
      contract: commandContract(command, { timeout_ms: 200 }),
      envelope: envelope(),
      artifactsDir: root,
      commandExecutor: verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: root },
        id: "timeout",
        commandEnv: { ...process.env, VERIFY_GRANDCHILD_PID_FILE: pidFile },
      }),
    });

    await vi.waitFor(
      async () => {
        const raw = await readFile(pidFile, "utf8");
        expect(Number(raw)).toBeGreaterThan(0);
      },
      { timeout: 2000 },
    );
    const grandchildPid = Number(await readFile(pidFile, "utf8"));

    const outcome = await runPromise;
    expect(outcome.checks[0]).toMatchObject({
      outcome: "failed",
      message: "command timed out",
      evidence: { kind: "command", timed_out: true, exit_code: null, cwd: root },
    });

    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(grandchildPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 4000 },
    );
  });

  it("runs bashisms in the stage cwd with the curated env", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-verify-bash-"));
    await mkdir(path.join(root, "sub"));
    const outcome = await runCompletionContract({
      contract: commandContract('[[ -n "$SF_VERIFY_MARK" ]] && [[ -z "${SF_VERIFY_HOST_ONLY:-}" ]] && pwd', { cwd: "sub" }),
      envelope: envelope(),
      artifactsDir: root,
      commandExecutor: verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: root },
        id: "bash",
        commandEnv: { PATH: process.env.PATH, SF_VERIFY_MARK: "1" },
      }),
    });
    expect(outcome.checks[0]).toMatchObject({ outcome: "passed", evidence: { exit_code: 0 } });
    expect(outcome.checks[0]?.evidence).toMatchObject({ cwd: path.join(root, "sub") });
    expect((outcome.checks[0]?.evidence as { stdout: string }).stdout.trim()).toBe(
      await realpath(path.join(root, "sub")),
    );
  });

  it("judges a verbose command by its exit code and keeps the first 64 KiB", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-verify-verbose-"));
    const outcome = await runCompletionContract({
      contract: commandContract("head -c 10000000 /dev/zero | tr '\\0' x; head -c 9000000 /dev/zero | tr '\\0' y >&2"),
      envelope: envelope(),
      artifactsDir: root,
      commandExecutor: verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: root }, id: "verbose" }),
    });
    expect(outcome.checks[0]).toMatchObject({ outcome: "passed", evidence: { exit_code: 0 } });
    const evidence = outcome.checks[0]?.evidence as { stdout: string; stderr: string };
    expect(evidence.stdout).toBe("x".repeat(64 * 1024));
    expect(evidence.stderr).toBe("y".repeat(64 * 1024));
  });

  it("reports a missing working directory as an error", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-verify-missing-"));
    const outcome = await runCompletionContract({
      contract: commandContract("true", { cwd: "nope" }),
      envelope: envelope(),
      artifactsDir: root,
      commandExecutor: verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: root }, id: "missing" }),
    });
    expect(outcome.checks[0]).toMatchObject({ outcome: "error" });
    expect(outcome.checks[0]?.message).toContain("Working directory does not exist");
  });
});

describe("command checks in a stage container", () => {
  it("runs through the container executor in the checkout, not as a Host child", async () => {
    const execute = vi.fn(async (_params: { command: string; timeoutMs?: number }) => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
    }));
    const executor = createContainerToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "c", root: "/workspace/checkout" },
      containerName: "stage-box",
      execute,
    });
    const outcome = await runCompletionContract({
      contract: commandContract("npm test", { cwd: "pkg", timeout_ms: 5000 }),
      envelope: envelope(),
      artifactsDir: await mkdtemp(path.join(tmpdir(), "sf-verify-container-")),
      commandExecutor: executor,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      containerName: "stage-box",
      command: "cd '/workspace/checkout/pkg' && npm test",
      timeoutMs: 5000,
    });
    expect(outcome.checks[0]).toMatchObject({
      outcome: "passed",
      evidence: { cwd: "/workspace/checkout/pkg", stdout: "ok\n" },
    });
  });

  it("runs a check without cwd in the checkout, not where docker exec starts", async () => {
    const execute = vi.fn(async (_params: { command: string }) => ({ stdout: "", stderr: "", exitCode: 0 }));
    const executor = createContainerToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "c", root: "/workspace/checkout" },
      containerName: "stage-box",
      execute,
    });
    const outcome = await runCompletionContract({
      contract: commandContract("npm test"),
      envelope: envelope(),
      artifactsDir: await mkdtemp(path.join(tmpdir(), "sf-verify-container-")),
      commandExecutor: executor,
    });
    expect(execute.mock.calls[0]?.[0].command).toBe("cd '/workspace/checkout' && npm test");
    expect(outcome.checks[0]).toMatchObject({ outcome: "passed", evidence: { cwd: "/workspace/checkout" } });
  });

  it("reports a container timeout as a timed-out command", async () => {
    const executor = createContainerToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "c", root: "/workspace" },
      containerName: "stage-box",
      execute: async () => {
        throw toolExecTimeoutError(1000);
      },
    });
    const outcome = await runCompletionContract({
      contract: commandContract("sleep 60", { timeout_ms: 1000 }),
      envelope: envelope(),
      artifactsDir: await mkdtemp(path.join(tmpdir(), "sf-verify-container-")),
      commandExecutor: executor,
    });
    expect(outcome.checks[0]).toMatchObject({
      outcome: "failed",
      message: "command timed out",
      evidence: { timed_out: true, cwd: "/workspace" },
    });
  });

  it("maps the stage cwd onto the container desk", () => {
    const container = { containerName: "stage-box", containerDockerBin: "docker" };
    const bound = verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: "/host/checkout", checkoutRoot: "/host/checkout", ...container },
      id: "bound",
    });
    const unbound = verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: "/host/attempt", ...container }, id: "unbound" });
    const host = verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: "/host/checkout" }, id: "host" });
    expect([bound.kind, bound.workspace.root]).toEqual(["container", "/workspace/checkout"]);
    expect([unbound.kind, unbound.workspace.root]).toEqual(["container", "/workspace"]);
    expect([host.kind, host.workspace.root]).toEqual(["host", "/host/checkout"]);
  });
});
