import type { OwnerScope } from "../owner/ownerScope.js";
import { isCursorModelRef } from "../agent/cursorProvider.js";
import { asAgentBackendId, type AgentBackendId } from "../agent/agentBackend.js";
import { resolveStageBackend } from "../agent/resolveStagePort.js";
import { loadStageflowManifestOutcome } from "../config/loadStageflowManifest.js";
import { BROWSER_ENV_PREFIX } from "../browser/browserHost.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { ensureStageCacheDirs } from "./stageCacheEnv.js";
import {
  buildStageEnvironment,
  type ResolvedStageGrants,
} from "./stageEnvironment.js";
import { overlayStageBindingEnv, stageBindingEnvFromRun } from "./stageRoots.js";
import { prepareResumeAttemptHome } from "./resumeAttemptPrep.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import type { RunMeta, RunStore } from "../runstore/port.js";
import type { TaskFile } from "../types/task.js";
import { resolveStageBrowserEnv } from "../browser/stageBrowserEnv.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import { acquireStageProfile } from "../browser/stageProfileLock.js";
import { createRunLiveness } from "../browser/runLiveness.js";
import { runOwnerScope } from "../browser/ownerScope.js";
import { isHumanLoginStage } from "../browser/humanLogin.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import type { LoadedStageConfig } from "../types/stage.js";
import type { DerivedBindingKind } from "./repositoryMaterialize.js";
import {
  CAPABILITY_UNAVAILABLE_FINDING,
  capabilityUnavailableMessage,
  refusedLocalToolUse,
  unavailableStageCapability,
} from "../server/hostCapabilities.js";

/** Why a stage in `inprocess` mode still runs in the stage worker, or undefined when its loop runs in the Host. */
export async function workerFallbackReason(
  mode: StageExecutionMode,
  input: {
    stage: Pick<LoadedStageConfig, "model" | "agent">;
    pipelineAgent: string | undefined;
    projectRoot: string;
  },
): Promise<string | undefined> {
  if (mode !== "inprocess") return undefined;
  if (isCursorModelRef(input.stage.model ?? "")) {
    return "cursor model runs its own tool loop";
  }
  const manifest = await loadStageflowManifestOutcome(input.projectRoot).catch(
    () => undefined,
  );
  const backend: AgentBackendId = resolveStageBackend({
    global:
      manifest?.ok === true
        ? asAgentBackendId(manifest.value.manifest.agent)
        : undefined,
    pipeline: asAgentBackendId(input.pipelineAgent),
    stage: asAgentBackendId(input.stage.agent),
  });
  return backend === "claude" ? "claude adapter runs its own tool loop" : undefined;
}

/** Why this stage may not start on this Host (a local MCP server, its model or its agent backend is switched off), or undefined. */
export async function stageCapabilityFailure(input: {
  stageId: string;
  stage: Pick<LoadedStageConfig, "model" | "agent" | "mcp" | "browser" | "channels">;
  pipelineAgent: string | undefined;
  projectRoot: string;
}): Promise<string | undefined> {
  for (const name of input.stage.mcp ?? []) {
    const use = await refusedLocalToolUse(input.projectRoot, name);
    if (use !== undefined) {
      return `${CAPABILITY_UNAVAILABLE_FINDING}: Stage "${input.stageId}" uses MCP server "${name}", which ${use}, and this Host does not offer local_tool_servers`;
    }
  }
  const manifest = await loadStageflowManifestOutcome(input.projectRoot).catch(() => undefined);
  const backend = resolveStageBackend({
    global: manifest?.ok === true ? asAgentBackendId(manifest.value.manifest.agent) : undefined,
    pipeline: asAgentBackendId(input.pipelineAgent),
    stage: asAgentBackendId(input.stage.agent),
  });
  const capability = unavailableStageCapability({ model: input.stage.model, backend, browser: input.stage.browser, channels: input.stage.channels });
  return capability === undefined
    ? undefined
    : `${CAPABILITY_UNAVAILABLE_FINDING}: ${capabilityUnavailableMessage(capability, input.stageId)}`;
}

/** True when this stage's loop runs in a stage worker child process. */
export async function stageRunsInWorker(
  mode: StageExecutionMode,
  input: Parameters<typeof workerFallbackReason>[1],
): Promise<boolean> {
  if (mode === "process") return true;
  return (await workerFallbackReason(mode, input)) !== undefined;
}

/**
 * The environment every tool, `command` verify check and MCP server of an `inprocess` attempt gets.
 * Built exactly as `StageProcessLauncher` builds a stage worker's child environment, minus the
 * worker-only entries (auth path, Host home, channel and email hand-off).
 */
export function buildInprocessStageEnv(input: {
  hostEnv: NodeJS.ProcessEnv;
  owner: OwnerScope;
  grants?: ResolvedStageGrants;
  attemptHome?: string;
  browserEnv?: Record<string, string>;
  binding: { env: Record<string, string>; kind: DerivedBindingKind };
}): { env: Record<string, string>; warnings: string[] } {
  const built = buildStageEnvironment({
    hostEnv: input.hostEnv,
    owner: input.owner,
    cacheVars: ensureStageCacheDirs(),
    ...(input.grants !== undefined ? { grants: input.grants } : {}),
    ...(input.attemptHome !== undefined ? { attemptHome: input.attemptHome } : {}),
    ...(input.browserEnv !== undefined ? { runVars: input.browserEnv } : {}),
    packageVersion: PACKAGE_VERSION,
  });
  const overlaid = overlayStageBindingEnv(
    built.env,
    input.binding.env,
    input.binding.kind,
  );
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(overlaid)) {
    if (value === undefined) continue;
    if (input.browserEnv !== undefined && name.startsWith(BROWSER_ENV_PREFIX)) continue;
    env[name] = value;
  }
  return { env: { ...env, ...input.browserEnv }, warnings: built.warnings };
}

/** The curated environment for a resumed attempt in `inprocess` mode: its secrets, home and browser env, built like a fresh attempt's. */
export async function prepareInprocessResumeEnv(input: {
  owner: OwnerScope;
  store: RunStore;
  runId: string;
  stageId: string;
  attempt: number;
  workspaceDir: string;
  meta: RunMeta;
  task: TaskFile;
  stage: LoadedStageConfig;
  dag: Parameters<typeof isHumanLoginStage>[0];
  browser: StageBrowserSupport;
}): Promise<{ env: Record<string, string>; cleanup: () => void }> {
  const { store, runId, stageId, stage, browser } = input;
  const prep = await prepareResumeAttemptHome({
    workspaceDir: input.workspaceDir,
    stageId,
    attempt: input.attempt,
    secrets: stage.secrets,
    hostEnv: process.env,
    owner: input.owner,
    logContext: { run_id: runId, stage_id: stageId },
  });
  try {
    if (stage.browser?.profile !== undefined) {
      const acquired = await acquireStageProfile(browser, {
        scope: await runOwnerScope(browser, { runId }),
        profile: stage.browser.profile,
        owner: { runId, stageId },
        isRunLive: createRunLiveness(store),
        halted: () => true,
      });
      if (acquired === "halted") {
        throw new Error(
          `browser profile "${stage.browser.profile}" is held by another run`,
        );
      }
    }
    const browserEnv = await resolveStageBrowserEnv(browser, {
      runId,
      stageId,
      scope: await runOwnerScope(browser, { runId }),
      runDir: input.workspaceDir,
      browser: stage.browser,
      attempt: input.attempt,
      humanLogin: isHumanLoginStage(
        input.dag,
        definitionIdForInstance(input.meta.pipeline_dag, stageId),
        stage.browser,
      ),
      resuming: true,
    });
    const binding = stageBindingEnvFromRun({
      meta: input.meta,
      task: input.task,
      runWorkspaceDir: input.workspaceDir,
      hostEnv: process.env,
    });
    const { env } = buildInprocessStageEnv({
      hostEnv: process.env,
      owner: input.owner,
      grants: prep.grants,
      attemptHome: prep.attemptHome,
      ...(browserEnv !== undefined ? { browserEnv } : {}),
      binding,
    });
    return { env, cleanup: prep.cleanup };
  } catch (err) {
    prep.cleanup();
    throw err;
  }
}
