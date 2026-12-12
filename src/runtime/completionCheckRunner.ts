import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { assertEnvelopePayload } from "../envelope/payloadSchema.js";
import { redactString } from "../logging/redact.js";
import { getNamedSecrets } from "../logging/namedSecrets.js";
import {
  judgeFunctionVerification,
  type FunctionCheckInvoker,
  type FunctionRevisionLookup,
} from "../envelope/functionVerification.js";
import type { JsonValue } from "../functions/protocol.js";
import type { CompletionCheck, CompletionContract } from "../types/completion.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { StageGateKind } from "../types/stage.js";
import { inspectArtifactUnderRoot } from "./artifactDiskInspect.js";
import type { ToolExecutor } from "../toolExecutor/types.js";

/** The result of executing a pipeline-owned command. */
type CommandExecution = {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  error?: string;
};

/** A completed operator interaction, normalized outside the agent adapter. */
export type GateDecision = {
  kind: StageGateKind;
  status: "accepted" | "rejected" | "answered";
  prompt_id?: string;
};

export type GateDecisionProvider = {
  listDecisions(kind: StageGateKind): Promise<readonly GateDecision[]>;
};

/**
 * A VCS-neutral checkout baseline. `fingerprint` is owned by the provider:
 * for example, a blob hash, an mtime/content hash pair, or a Git index value.
 */
export type CheckoutSnapshot = {
  entries: readonly { path: string; fingerprint: string }[];
};

export type CheckoutChange = {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
};

export type CheckoutCapability = {
  capture(): Promise<CheckoutSnapshot>;
  changesSince(before: CheckoutSnapshot): Promise<readonly CheckoutChange[]>;
};

/** The agent's explicit acknowledgement of every item in one checklist. */
export type ChecklistAttestation = {
  check_id: string;
  items: readonly string[];
};

export type CompletionCheckRunnerInput = {
  contract: CompletionContract;
  envelope: StageEnvelope;
  /** The stage's declared payload_schema, when it has one. */
  payloadSchema?: unknown;
  /** Absolute attempt artifact directory. */
  artifactsDir: string;
  /**
   * Runs command checks: the stage attempt's executor, which owns their environment. A check without
   * its own `cwd` runs in `workspace.root`.
   */
  commandExecutor?: ToolExecutor;
  gates?: GateDecisionProvider;
  /** Captured before the agent attempt began. */
  checkoutBefore?: CheckoutSnapshot;
  checkout?: CheckoutCapability;
  /** Why the runtime could not establish the required pre-stage baseline. */
  checkoutError?: string;
  /** Names the baseline in failure messages, e.g. `stage implement first started (attempt 1)`. */
  checkoutBaselineLabel?: string;
  checklistAttestations?: readonly ChecklistAttestation[];
  /** Re-runs the Host login check against the stage's own browser session. */
  browserLogin?: () => Promise<{
    state: "logged_in" | "logged_out" | "unknown";
    logged_in: boolean | null;
    url: string;
  }>;
  functionRevision?: FunctionRevisionLookup;
  functions?: FunctionCheckInvoker;
  runId?: string;
  stageId?: string;
  attempt?: number;
  onCheckStart?: (check: CompletionCheck) => Promise<void> | void;
  onCheckComplete?: (result: CompletionCheckResult) => Promise<void> | void;
};

export type CommandCheckEvidence = {
  kind: "command";
  command: string;
  cwd?: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  error?: string;
};

export type ArtifactCheckEvidence = {
  kind: "artifact";
  path: string;
  exists: boolean;
  file_type: "file" | "directory" | "symlink" | "other" | "missing";
  size_bytes?: number;
  sha256?: string;
};

export type PayloadSchemaCheckEvidence = {
  kind: "payload_schema";
  schema_declared: boolean;
  payload_present: boolean;
  validation_error?: string;
};

export type GateCheckEvidence = {
  kind: "gate";
  gate_kind: StageGateKind;
  decisions: GateDecision[];
};

export type CheckoutChangesCheckEvidence = {
  kind: "checkout_changes";
  changes: CheckoutChange[];
  claimed_paths?: string[];
  missing_claimed_paths?: string[];
  unclaimed_changed_paths?: string[];
};

export type ChecklistCheckEvidence = {
  kind: "checklist";
  expected_items: string[];
  attested_items: string[];
  missing_items: string[];
  unexpected_items: string[];
};

export type BrowserLoginCheckEvidence = {
  kind: "browser_login";
  state?: "logged_in" | "logged_out" | "unknown";
  url?: string;
};

export type FunctionCheckEvidence = {
  kind: "function";
  function_id?: string;
  revision?: number;
  code?: string;
  passed?: boolean;
  details?: JsonValue;
};

export type CompletionCheckEvidence =
  | BrowserLoginCheckEvidence
  | FunctionCheckEvidence
  | CommandCheckEvidence
  | ArtifactCheckEvidence
  | PayloadSchemaCheckEvidence
  | GateCheckEvidence
  | CheckoutChangesCheckEvidence
  | ChecklistCheckEvidence;

export type CompletionCheckResult = {
  check_id: string;
  check_type: CompletionCheck["type"];
  outcome: "passed" | "failed" | "error";
  message?: string;
  evidence: CompletionCheckEvidence;
};

export type CompletionVerificationResult = {
  outcome: "passed" | "failed";
  checks: CompletionCheckResult[];
  failed_check_ids: string[];
};

const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;

function capOutput(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.byteLength <= MAX_COMMAND_OUTPUT_BYTES
    ? text
    : bytes.subarray(0, MAX_COMMAND_OUTPUT_BYTES).toString("utf8");
}

function isTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "timeout";
}

async function executeCommand(
  executor: ToolExecutor,
  command: string,
  cwd: string,
  timeoutMs: number | undefined,
): Promise<CommandExecution> {
  try {
    const run = await executor.exec({
      command,
      cwd,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    return {
      exit_code: run.exitCode,
      stdout: capOutput(run.stdout),
      stderr: capOutput(run.stderr),
      timed_out: false,
    };
  } catch (error) {
    if (isTimeout(error)) {
      return { exit_code: null, stdout: "", stderr: "", timed_out: true };
    }
    return {
      exit_code: null,
      stdout: "",
      stderr: "",
      timed_out: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function result(
  check: CompletionCheck,
  outcome: CompletionCheckResult["outcome"],
  evidence: CompletionCheckEvidence,
  message?: string,
): CompletionCheckResult {
  return {
    check_id: check.id,
    check_type: check.type,
    outcome,
    ...(message !== undefined ? { message } : {}),
    evidence,
  };
}

function resolveCommandCwd(
  check: Extract<CompletionCheck, { type: "command" }>,
  executor: ToolExecutor,
): string {
  const base = executor.workspace.root;
  if (check.cwd === undefined) return base;
  return executor.kind === "container"
    ? path.posix.resolve(base, check.cwd)
    : path.resolve(base, check.cwd);
}

async function runCommandCheck(
  check: Extract<CompletionCheck, { type: "command" }>,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  const executor = input.commandExecutor;
  if (executor === undefined) {
    return result(
      check,
      "error",
      { kind: "command", command: check.run, exit_code: null, stdout: "", stderr: "", timed_out: false },
      "command check requires a command executor",
    );
  }
  const cwd = resolveCommandCwd(check, executor);
  const execution = await executeCommand(executor, check.run, cwd, check.timeout_ms);
  const redact = (text: string) => redactString(text, { namedSecrets: getNamedSecrets() });
  const evidence: CommandCheckEvidence = {
    kind: "command",
    command: check.run,
    cwd,
    exit_code: execution.exit_code,
    stdout: redact(execution.stdout),
    stderr: redact(execution.stderr),
    timed_out: execution.timed_out,
    ...(execution.error !== undefined ? { error: redact(execution.error) } : {}),
  };
  if (execution.timed_out) return result(check, "failed", evidence, "command timed out");
  if (execution.error !== undefined) return result(check, "error", evidence, evidence.error);
  if (execution.exit_code !== 0) return result(check, "failed", evidence, `command exited with code ${execution.exit_code ?? "unknown"}`);
  return result(check, "passed", evidence);
}

async function inspectArtifact(artifactsDir: string, relativePath: string): Promise<ArtifactCheckEvidence> {
  const presence = await inspectArtifactUnderRoot(artifactsDir, relativePath);
  if (presence.file_type === "missing") {
    return { kind: "artifact", path: relativePath, exists: false, file_type: "missing" };
  }
  if (presence.file_type !== "file" || presence.absolutePath === undefined) {
    return {
      kind: "artifact",
      path: relativePath,
      exists: true,
      file_type: presence.file_type,
    };
  }
  const content = await readFile(presence.absolutePath);
  return {
    kind: "artifact",
    path: relativePath,
    exists: true,
    file_type: "file",
    size_bytes: presence.size_bytes,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

async function runArtifactCheck(
  check: Extract<CompletionCheck, { type: "artifact" }>,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  try {
    const evidence = await inspectArtifact(input.artifactsDir, check.path);
    if (evidence.file_type !== "file") {
      return result(check, "failed", evidence, `artifact is ${evidence.file_type}`);
    }
    if (check.nonempty === true && evidence.size_bytes === 0) {
      return result(check, "failed", evidence, "artifact is empty");
    }
    return result(check, "passed", evidence);
  } catch (error) {
    return result(
      check,
      "error",
      { kind: "artifact", path: check.path, exists: false, file_type: "missing" },
      error instanceof Error ? error.message : String(error),
    );
  }
}

function runPayloadSchemaCheck(
  check: Extract<CompletionCheck, { type: "payload_schema" }>,
  input: CompletionCheckRunnerInput,
): CompletionCheckResult {
  const evidence: PayloadSchemaCheckEvidence = {
    kind: "payload_schema",
    schema_declared: input.payloadSchema !== undefined,
    payload_present: input.envelope.payload !== undefined,
  };
  if (input.payloadSchema === undefined) {
    evidence.validation_error = "stage does not declare payload_schema";
    return result(check, "error", evidence, evidence.validation_error);
  }
  try {
    assertEnvelopePayload(input.envelope, input.payloadSchema);
    return result(check, "passed", evidence);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    evidence.validation_error = message;
    return result(check, "failed", evidence, message);
  }
}

async function runGateCheck(
  check: Extract<CompletionCheck, { type: "gate" }>,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  const baseEvidence: GateCheckEvidence = { kind: "gate", gate_kind: check.kind, decisions: [] };
  if (!input.gates) {
    return result(check, "error", baseEvidence, "gate check requires a gate decision provider");
  }
  try {
    const decisions = [...(await input.gates.listDecisions(check.kind))]
      .filter((decision) => decision.kind === check.kind)
      .sort((a, b) => (a.prompt_id ?? "").localeCompare(b.prompt_id ?? "") || a.status.localeCompare(b.status));
    const evidence: GateCheckEvidence = { ...baseEvidence, decisions };
    const accepted = decisions.some((decision) => decision.status === "accepted");
    const answered = decisions.some((decision) => decision.status === "answered");
    const passes = check.kind === "confirm" ? accepted : accepted || answered;
    return passes
      ? result(check, "passed", evidence)
      : result(check, "failed", evidence, `no accepted ${check.kind} gate decision`);
  } catch (error) {
    return result(check, "error", baseEvidence, error instanceof Error ? error.message : String(error));
  }
}

function normalizeCheckoutPath(value: string): string | undefined {
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    return undefined;
  }
  return normalized;
}

function claimedPaths(
  payload: Record<string, unknown> | undefined,
  fields: readonly string[] | undefined,
): { paths: string[]; invalid: string[] } {
  if (fields === undefined) return { paths: [], invalid: [] };
  const paths: string[] = [];
  const invalid: string[] = [];
  for (const field of fields) {
    const value = payload?.[field];
    if (!Array.isArray(value)) {
      invalid.push(field);
      continue;
    }
    for (const candidate of value) {
      if (typeof candidate !== "string") {
        invalid.push(field);
        continue;
      }
      const normalized = normalizeCheckoutPath(candidate);
      if (normalized === undefined) invalid.push(candidate);
      else paths.push(normalized);
    }
  }
  return { paths: [...new Set(paths)].sort(), invalid: [...new Set(invalid)].sort() };
}

async function runCheckoutChangesCheck(
  check: Extract<CompletionCheck, { type: "checkout_changes" }>,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  const empty: CheckoutChangesCheckEvidence = { kind: "checkout_changes", changes: [] };
  if (input.checkoutError !== undefined) {
    return result(check, "error", empty, input.checkoutError);
  }
  if (!input.checkout || !input.checkoutBefore) {
    return result(check, "error", empty, "checkout check requires a before snapshot and checkout capability");
  }
  try {
    const rawChanges = await input.checkout.changesSince(input.checkoutBefore);
    const changes = [...rawChanges]
      .map((change) => ({ ...change, path: normalizeCheckoutPath(change.path) }))
      .filter((change): change is CheckoutChange => change.path !== undefined)
      .sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status));
    const { paths, invalid } = claimedPaths(input.envelope.payload, check.path_fields);
    const changedPaths = [...new Set(changes.map((change) => change.path))];
    const evidence: CheckoutChangesCheckEvidence = {
      kind: "checkout_changes",
      changes,
      ...(check.path_fields !== undefined ? { claimed_paths: paths } : {}),
    };
    if (changes.length === 0) return result(check, "failed", evidence, `checkout has no changes since ${input.checkoutBaselineLabel ?? "this attempt started"}`);
    if (invalid.length > 0) return result(check, "failed", evidence, `invalid claimed checkout paths: ${invalid.join(", ")}`);
    if (check.path_fields !== undefined) {
      const claimed = new Set(paths);
      const actual = new Set(changedPaths);
      const missing = paths.filter((item) => !actual.has(item));
      const unclaimed = changedPaths.filter((item) => !claimed.has(item));
      if (missing.length > 0) evidence.missing_claimed_paths = missing;
      if (unclaimed.length > 0) evidence.unclaimed_changed_paths = unclaimed;
      if (missing.length > 0 || unclaimed.length > 0) {
        const since = input.checkoutBaselineLabel ?? "this attempt started";
        const parts = [
          ...(missing.length > 0
            ? [`claimed but unchanged since ${since}: ${missing.join(", ")}`]
            : []),
          ...(unclaimed.length > 0
            ? [`changed but not claimed: ${unclaimed.join(", ")}`]
            : []),
        ];
        return result(check, "failed", evidence, `claimed checkout paths do not match observed changes (${parts.join("; ")})`);
      }
    }
    return result(check, "passed", evidence);
  } catch (error) {
    return result(check, "error", empty, error instanceof Error ? error.message : String(error));
  }
}

function runChecklistCheck(
  check: Extract<CompletionCheck, { type: "checklist" }>,
  input: CompletionCheckRunnerInput,
): CompletionCheckResult {
  const attestation = input.checklistAttestations?.find((item) => item.check_id === check.id);
  const attested = [...new Set(attestation?.items ?? [])].sort();
  const expected = [...check.items].sort();
  const attestedSet = new Set(attested);
  const expectedSet = new Set(expected);
  const evidence: ChecklistCheckEvidence = {
    kind: "checklist",
    expected_items: expected,
    attested_items: attested,
    missing_items: expected.filter((item) => !attestedSet.has(item)),
    unexpected_items: attested.filter((item) => !expectedSet.has(item)),
  };
  if (evidence.missing_items.length > 0 || evidence.unexpected_items.length > 0) {
    return result(check, "failed", evidence, "checklist attestation does not match required items");
  }
  return result(check, "passed", evidence);
}

async function runBrowserLoginCheck(
  check: Extract<CompletionCheck, { type: "browser_login" }>,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  const empty: BrowserLoginCheckEvidence = { kind: "browser_login" };
  if (input.browserLogin === undefined) {
    return result(check, "error", empty, "browser_login check requires a browser session");
  }
  try {
    const observed = await input.browserLogin();
    const evidence: BrowserLoginCheckEvidence = {
      kind: "browser_login",
      state: observed.state,
      url: observed.url,
    };
    return observed.logged_in === true
      ? result(check, "passed", evidence)
      : result(
          check,
          "failed",
          evidence,
          `the Host login check still sees a ${observed.state === "unknown" ? "session it cannot confirm" : "logged-out session"}`,
        );
  } catch (error) {
    return result(check, "error", empty, error instanceof Error ? error.message : String(error));
  }
}

async function runCheck(
  check: CompletionCheck,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  switch (check.type) {
    case "command":
      return runCommandCheck(check, input);
    case "artifact":
      return runArtifactCheck(check, input);
    case "payload_schema":
      return runPayloadSchemaCheck(check, input);
    case "gate":
      return runGateCheck(check, input);
    case "checkout_changes":
      return runCheckoutChangesCheck(check, input);
    case "checklist":
      return runChecklistCheck(check, input);
    case "browser_login":
      return runBrowserLoginCheck(check, input);
    case "function":
      return runFunctionCheck(check, input);
  }
}

async function runFunctionCheck(
  check: Extract<CompletionCheck, { type: "function" }>,
  input: CompletionCheckRunnerInput,
): Promise<CompletionCheckResult> {
  const revision = await input.functionRevision?.(check.function);
  const evidence = {
    kind: "function" as const,
    function_id: check.function,
    ...(typeof revision === "number" ? { revision } : {}),
  };
  if (typeof revision !== "number") {
    return result(check, "error", { ...evidence, code: "exception" }, "function revision is not pinned for this run");
  }
  if (input.functions === undefined) {
    return result(check, "error", { ...evidence, code: "exception" }, "function invoker is not available");
  }
  let response;
  try {
    response = await input.functions.invoke({
      functionId: check.function,
      revision,
      grants: check.grants,
      phase: "after",
      checkId: check.id,
      envelope: input.envelope,
      runId: input.runId,
      stageId: input.stageId,
      attempt: input.attempt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return result(check, "error", { ...evidence, code: "exception" }, message);
  }
  const verdict = judgeFunctionVerification(response, revision);
  if (verdict.outcome === "error") {
    return result(check, "error", { ...evidence, code: verdict.code }, verdict.message);
  }
  return result(
    check,
    verdict.outcome,
    {
      ...evidence,
      passed: verdict.outcome === "passed",
      ...(verdict.details !== undefined ? { details: verdict.details } : {}),
    },
    verdict.message,
  );
}

export async function runCompletionContract(
  input: CompletionCheckRunnerInput,
): Promise<CompletionVerificationResult> {
  const checks: CompletionCheckResult[] = [];
  for (const check of input.contract.checks) {
    await input.onCheckStart?.(check);
    const completed = await runCheck(check, input);
    await input.onCheckComplete?.(completed);
    checks.push(completed);
    if (
      completed.check_type === "function" &&
      completed.outcome === "error" &&
      completed.evidence.kind === "function" &&
      completed.evidence.code === "cancelled"
    ) {
      break;
    }
  }
  const failedCheckIds = checks
    .filter((check) => check.outcome !== "passed")
    .map((check) => check.check_id);
  return {
    outcome: failedCheckIds.length === 0 ? "passed" : "failed",
    checks,
    failed_check_ids: failedCheckIds,
  };
}
