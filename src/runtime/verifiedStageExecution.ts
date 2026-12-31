/**
 * After-phase VSE. Runs IR `CompletionContract` (YAML: `verify` when after).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { StageRunResult } from "../agent/port.js";
import { listQaExchanges } from "../hitl/qaTrail.js";
import {
  attemptArtifactsDir,
  attemptWorkspaceDir,
} from "../runstore/workspaceLayout.js";
import type { RunStore } from "../runstore/port.js";
import type { ResolvedPipelineDag } from "../types/pipeline.js";
import type { StageConfig } from "../types/stage.js";
import type { StageEnvelope } from "../types/envelope.js";
import {
  COMPLETION_VERIFICATION_FAILURE_PREFIX,
} from "../types/completion.js";
import {
  runCompletionContract,
  type CheckoutCapability,
  type CheckoutSnapshot,
  type GateDecisionProvider,
} from "./completionCheckRunner.js";
import {
  resolveStageCheckoutBaseline,
} from "./completionCheckoutBaseline.js";
import { createGitCheckoutCapability } from "./gitCheckoutCapability.js";
import { buildEnv } from "../git/exec.js";
import { isConfinedOwner, runWithOwner } from "../owner/context.js";
import type { BrowserRunner } from "../browser/browserHost.js";
import { readStagePersistedBrowserEnv } from "../browser/stageBrowserEnv.js";
import { defaultBrowserRunner } from "../browser/browserTeardown.js";
import {
  runLoginCheck,
  type LoginCheckConfig,
  type LoginCheckOptions,
} from "../browser/loginCheck.js";
import type { StageRoots } from "./stageRoots.js";
import type { FunctionCheckScope } from "../envelope/functionVerification.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { createContainerToolExecutor } from "../toolExecutor/container.js";
import { createLocalToolExecutor } from "../toolExecutor/local.js";
import type { ToolExecutor } from "../toolExecutor/types.js";
import { SANDBOX_MOUNT_PATH, sandboxBrowserEnv } from "./sandboxContainer.js";

/** Sidecar written before completion command checks so they can inspect fork_choice. */
export async function readCompletionCandidateEnvelope(
  workspaceDir: string,
  stageId: string,
  attempt: number,
): Promise<StageEnvelope | undefined> {
  try {
    const file = path.join(
      attemptWorkspaceDir(workspaceDir, stageId, attempt),
      COMPLETION_CANDIDATE_ENVELOPE_FILENAME,
    );
    return JSON.parse(await readFile(file, "utf8")) as StageEnvelope;
  } catch {
    return undefined;
  }
}

export const COMPLETION_CANDIDATE_ENVELOPE_FILENAME =
  "completion-candidate-envelope.json";

type VerifyRoots = Pick<StageRoots, "cwd" | "checkoutRoot" | "containerName" | "containerDockerBin">;

/**
 * Where an attempt's command checks run: the stage container when the attempt has one, else the Host.
 * In the container, the stage's bound checkout is `/workspace/checkout` and anything else is `/workspace`.
 */
export function verifyCommandExecutor(options: {
  roots: VerifyRoots;
  id: string;
  owner: OwnerScope;
  commandEnv?: NodeJS.ProcessEnv;
}): ToolExecutor {
  const { roots, id, owner, commandEnv } = options;
  if (roots.containerName !== undefined) {
    const root =
      roots.checkoutRoot !== undefined && roots.cwd === roots.checkoutRoot
        ? `${SANDBOX_MOUNT_PATH}/checkout`
        : SANDBOX_MOUNT_PATH;
    const shellEnv = sandboxBrowserEnv({ ...process.env, ...commandEnv });
    return createContainerToolExecutor({
      workspace: { owner, id, root },
      containerName: roots.containerName,
      ...(roots.containerDockerBin !== undefined ? { dockerBin: roots.containerDockerBin } : {}),
      ...(shellEnv !== undefined ? { shellEnv } : {}),
    });
  }
  return createLocalToolExecutor({
    workspace: { owner, id, root: roots.cwd },
    ...(commandEnv !== undefined
      ? { spawnHook: (context) => ({ ...context, env: commandEnv }) }
      : {}),
  });
}

/**
 * The checkout snapshot reads the Host checkout, which the sandbox desk syncs back before verify. A
 * worktree's `.git` copied into the container points at a Host path, so git cannot run there yet.
 */
function checkoutExecutor(checkoutRoot: string, id: string, owner: OwnerScope): ToolExecutor {
  return createLocalToolExecutor({
    workspace: { owner, id, root: checkoutRoot },
    // Another owner's snapshot runs git as `runGit` does for them; git runs what the checkout's configuration names.
    ...(isConfinedOwner(owner)
      ? { spawnHook: (context) => ({ ...context, env: runWithOwner(owner, () => buildEnv()) }) }
      : {}),
  });
}

export type VerifiedStageExecution = {
  /** Establish durable observation before agent work begins. */
  prepare(): Promise<void>;
  /** Accept a successful agent result only when its contract passes. */
  verify(candidate: Extract<StageRunResult, { ok: true }>): Promise<StageRunResult>;
};

export function completionVerificationFailureReason(
  failedCheckIds: readonly string[],
): string {
  return `${COMPLETION_VERIFICATION_FAILURE_PREFIX} ${failedCheckIds.join(", ")}`;
}

function gateDecisionsForAttempt(options: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  stageId: string;
  attempt: number;
}): GateDecisionProvider {
  const { owner } = options;
  const { store, runId, stageId, attempt } = options;
  return {
    async listDecisions(kind) {
      const events = await store.listStageEvents(owner, runId, stageId, attempt);
      return listQaExchanges(events)
        .filter((exchange) => exchange.prompt.kind === kind && exchange.answer !== null)
        .map((exchange) => {
          const answer = exchange.answer!;
          if (answer.kind === "confirm" || answer.kind === "artifact_backed") {
            return {
              kind,
              prompt_id: exchange.prompt.id,
              status: answer.decision === "accept" ? "accepted" as const : "rejected" as const,
            };
          }
          return { kind, prompt_id: exchange.prompt.id, status: "answered" as const };
        });
    },
  };
}

/**
 * Owns the verification lifecycle for one immutable stage attempt: establish
 * observation before agent work, then persist evidence before accepting a
 * candidate handoff. Agent lifecycle and final stage status stay outside this
 * module in stageRunner.
 */
export function createVerifiedStageExecution(options: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  stageId: string;
  attempt: number;
  stage: StageConfig;
  dag?: ResolvedPipelineDag;
  roots: StageRoots;
  commandEnv?: NodeJS.ProcessEnv;
  browserLogin?: {
    check: LoginCheckConfig;
    runner?: BrowserRunner;
    options?: LoginCheckOptions;
  };
  functions?: FunctionCheckScope;
  /** A feedback-loop replay launch: judge it from where it starts, not from the earlier pass. */
  replayLaunch?: boolean;
}): VerifiedStageExecution {
  const { owner, store, runId, stageId, attempt, stage, dag, roots, commandEnv } = options;
  const contract = dag?.nodes.find((node) => node.id === stageId)?.completion;
  const executorId = `${runId}:${stageId}:${attempt}`;
  let checkout: CheckoutCapability | undefined;
  let checkoutBefore: CheckoutSnapshot | undefined;
  let checkoutError: string | undefined;
  let checkoutBaselineLabel: string | undefined;

  return {
    async prepare() {
      if (!contract?.checks.some((check) => check.type === "checkout_changes")) {
        return;
      }
      if (roots.checkoutRoot === undefined) {
        checkoutError = "checkout check requires a bound checkout";
        return;
      }
      checkout = createGitCheckoutCapability(
        checkoutExecutor(roots.checkoutRoot, executorId, owner),
      );
      try {
        const baseline = await resolveStageCheckoutBaseline({
          workspaceDir: roots.runWorkspaceDir,
          stageId,
          attempt,
          replayLaunch: options.replayLaunch === true,
          capture: () => checkout!.capture(),
        });
        checkoutBefore = baseline.snapshot;
        checkoutBaselineLabel = `stage ${stageId} first started (attempt ${baseline.attempt})`;
      } catch (error) {
        checkoutError = `could not capture checkout baseline: ${error instanceof Error ? error.message : String(error)}`;
      }
    },

    async verify(candidate) {
      if (contract === undefined) return candidate;
      try {
        const artifactsDir = attemptArtifactsDir(
          roots.runWorkspaceDir,
          stageId,
          attempt,
        );
        const attemptDir = attemptWorkspaceDir(
          roots.runWorkspaceDir,
          stageId,
          attempt,
        );
        await mkdir(attemptDir, { recursive: true });
        await writeFile(
          path.join(attemptDir, COMPLETION_CANDIDATE_ENVELOPE_FILENAME),
          `${JSON.stringify(candidate.envelope, null, 2)}\n`,
          "utf8",
        );
        const verification = await runCompletionContract({
          contract,
          envelope: candidate.envelope,
          payloadSchema: stage.payload_schema,
          artifactsDir,
          commandExecutor: verifyCommandExecutor({
            roots,
            id: executorId,
            owner: owner,
            ...(commandEnv !== undefined ? { commandEnv } : {}),
          }),
          gates: gateDecisionsForAttempt({ owner, store, runId, stageId, attempt }),
          checkout,
          checkoutBefore,
          checkoutError,
          checkoutBaselineLabel,
          checklistAttestations: candidate.envelope.checklist_attestations,
          ...(options.functions !== undefined
            ? {
                functions: { invoke: options.functions.invoke },
                functionRevision: options.functions.revision,
                runId,
                stageId,
                attempt,
              }
            : {}),
          ...(options.browserLogin !== undefined
            ? {
                browserLogin: async () => {
                  const env = await readStagePersistedBrowserEnv(
                    roots.runWorkspaceDir,
                    stageId,
                  );
                  if (env === undefined) {
                    throw new Error("browser session env is missing for this stage");
                  }
                  return runLoginCheck(
                    env,
                    options.browserLogin!.check,
                    options.browserLogin!.runner ?? defaultBrowserRunner,
                    options.browserLogin!.options,
                  );
                },
              }
            : {}),
          onCheckStart: async (check) => {
            await store.upsertVerificationCheckResult(owner, runId, stageId, {
              check_id: check.id,
              check_type: check.type,
              status: "running",
              started_at: new Date().toISOString(),
            }, { attempt });
          },
          onCheckComplete: async (check) => {
            await store.upsertVerificationCheckResult(owner, runId, stageId, {
              check_id: check.check_id,
              check_type: check.check_type,
              status: check.outcome === "passed" ? "passed" : "failed",
              finished_at: new Date().toISOString(),
              evidence: {
                ...check.evidence,
                ...(check.message !== undefined ? { message: check.message } : {}),
                ...(check.outcome === "error" ? { runner_outcome: "error" } : {}),
              },
            }, { attempt });
          },
        });
        await store.updateStageExecution(owner, runId, stageId, attempt, {
          verification_outcome: verification.outcome,
        });
        if (verification.outcome === "passed") return candidate;
        return {
          ok: false,
          reason: completionVerificationFailureReason(verification.failed_check_ids),
          ...(candidate.usage !== undefined ? { usage: candidate.usage } : {}),
        };
      } catch (error) {
        await store.updateStageExecution(owner, runId, stageId, attempt, {
          verification_outcome: "error",
        });
        throw error;
      }
    },
  };
}
