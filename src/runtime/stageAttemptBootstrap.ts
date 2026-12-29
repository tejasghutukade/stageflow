import path from "node:path";
import { Cause, Effect, Exit } from "effect";
import type { MemoryStorePort } from "../memory/store.js";
import { ownerScope } from "../owner/ownerScope.js";
import { createArtifactHostServices, type ArtifactHostServices } from "../artifacts/bindingQuery.js";
import { catalogRootsForArtifacts } from "../artifacts/projectScope.js";
import {
  listPublishedIdsForAttempt,
  publishSessionArtifact,
  SessionPublishError,
  workerPublishArtifact,
  workerPublishedIds,
  type SessionPublishContext,
} from "../artifacts/sessionPublish.js";
import { artifactPublishStores, hostArtifactStore } from "../runstore/createStore.js";
import { createEmailHost, stageEmail, workerStageEmail, validateStageEmailAccounts, type EmailHost } from "../email/host.js";
import { ChannelError } from "../channels/errors.js";
import { createChannelHost, stageChannels, validateStageChannelConnections, workerStageChannels, type ChannelHost } from "../channels/host.js";
import { bindStageMemory } from "../memory/access.js";
import { memoryHostFor } from "../memory/host.js";
import { workerMemoryForStage } from "../memory/worker.js";
import { memoryPrompt } from "../tools/memoryTools.js";
import { EmailError } from "../email/port.js";
import type {
  StagePort,
  FeedbackLoopContext,
  StageHandle,
  StageRepairContext,
  StageRunInput,
  StageSessionMode,
} from "../agent/port.js";
import { StagePortService, stagePortFromInstance } from "../agent/stagePortEffect.js";
import { resolveStageStallTimeoutMs } from "../agent/stallWatchdog.js";
import {
  bindingKindForOrigin,
  decideWorkspaceConfigTrust,
  type ConfigOriginRecord,
} from "../config/configOrigin.js";
import {
  loginCheckPromptBlock,
  readStageLoginCheck,
} from "../browser/loginCheck.js";
import { stageGateHandoff } from "../browser/stageHandoff.js";
import { humanLoginPromptBlock, isHumanLoginStage, ownBrowserPromptBlock } from "../browser/humanLogin.js";
import {
  BROWSER_SKILL_NAME,
  resolveBuiltinSkillFile,
} from "../config/builtinSkills.js";
import {
  resolveSkillByName,
  type SkillOrigin,
} from "../config/listSkills.js";
import { loadHostConfig } from "../config/hostConfig.js";
import { mkdir } from "node:fs/promises";
import {
  frozenSkillsDir,
  materializeRunSkills,
  readSkillPackFiles,
  runSkillsDir,
} from "./runSkills.js";
import {
  freezeHostLoginServers,
  hostLoginAttemptKey,
  type FrozenHostLoginServer,
} from "../config/hostLoginMcp.js";
import {
  MCP_CATALOG_FILENAME,
  STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV,
  StageMcpError,
  mcpCatalogExists,
  mcpCatalogPath,
  partitionHostLogin,
  resolveStageMcpServersDetailed,
  stampStagePromptArtifactsDir,
  type ResolvedMcpServers,
} from "../config/resolveStageMcpServers.js";
import { attemptArtifactsDir, attemptStreamLogPath } from "../runstore/workspaceLayout.js";
import {
  redactActivityEvent,
  redactBrowserActivityEvent,
  redactBrowserSecrets,
} from "../agent/streamLogRedact.js";
import {
  createStageStreamLogWriter,
  type StageStreamLogWriter,
} from "./stageStreamLog.js";
import { resolveCloneEmitContext, resolveForkEmitContext } from "../config/resolveForkEmitContext.js";
import { createAttemptQaTrailReader } from "../hitl/qaTrail.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";
import {
  collectMcpEnvNamedSecrets,
  digestSkillFiles,
  parseRunManifest,
  patchRunManifest,
  redactMcpServers,
  reuseFrozenMcpSetup,
  withSkillEntry,
  withStageMcpServers,
  withStageResolvedModel,
  type RunManifestSkill,
  type RunManifestV1,
} from "../runstore/runManifest.js";
import {
  getNamedSecrets,
  registerNamedSecrets,
} from "../logging/namedSecrets.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { ResolvedPipelineDag } from "../types/pipeline.js";
import type { LoadedStageConfig, StageConfig } from "../types/stage.js";
import type { TaskFile } from "../types/task.js";
import {
  assertPriorInputPayload,
  payloadInstanceMismatch,
} from "../envelope/payloadSchema.js";
import {
  buildCompletedEnvelopesFromRun,
  resolvePriorEnvelope,
  type ResolvePriorEnvelopeResult,
} from "./envelopeRouting.js";
import { assignment } from "./cloneSchedule.js";
import { resumeSessionFilePath, type StageAttemptContext } from "./stageAttemptContext.js";
import {
  bindingKindFromMeta,
  buildStageRoots,
  rootsForStageWorker,
  withResolvedAuthPath,
  type DerivedBindingKind,
  type StageRoots,
} from "./stageRoots.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type OperatorCatalog = {
  cwd?: string;
  agentDir?: string;
};

type OpenStageWithOperatorCatalogResult =
  | { ok: true; handle: StageHandle }
  | { ok: false; reason: string };

export type StageAttemptOpenInput = {
  agent: Pick<StagePort, "openStage">;
  store: RunStore;
  /** The run's owner: every store call for the run passes it. */
  owner: OwnerScope;
  runId: string;
  stage: LoadedStageConfig;
  task: TaskFile;
  dag: ResolvedPipelineDag;
  checkoutRoot?: string;
  workspaceDir: string;
  factoryCwd?: string;
  attemptCtx?: StageAttemptContext;
  operatorCatalog?: OperatorCatalog;
  onActivity?: StageRunInput["onActivity"];
  /** Test seam; defaults to the real createStageStreamLogWriter. */
  streamLogWriterFactory?: (streamLogPath: string) => StageStreamLogWriter;
  roots?: StageRoots;
  resumeToken?: string;
  sessionMode?: StageSessionMode;
  workerRoots?: boolean;
  completedEnvelopes?: Map<string, StageEnvelope>;
  stageId?: string;
  feedbackLoopContext?: FeedbackLoopContext;
  stageEnv?: Record<string, string>;
  /** Set in `inprocess` mode: the curated environment every host tool command runs with. */
  execEnv?: Record<string, string>;
  trustWorkspaceConfig?: string[];
  bindingKind?: DerivedBindingKind;
  /** Host-owned email bag; CLI in-process path falls back to createEmailHost. */
  email?: EmailHost;
  /** Host-owned artifact services. CLI without a Host creates its own. */
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  /** Host channel ledger. CLI without a Host creates its own. */
  channelHost?: ChannelHost;
};

export type StageAttemptOpenResult =
  | {
      ok: true;
      handle: StageHandle;
      roots: StageRoots;
      prior: StageEnvelope | null;
      stageEnv?: Record<string, string>;
    }
  | { ok: false; reason: string };

function resolveTrustWorkspaceConfig(explicit?: string[]): string[] {
  if (explicit !== undefined) return explicit;
  try {
    return loadHostConfig().trustWorkspaceConfig;
  } catch {
    return [];
  }
}

async function materializeFrozenSkill(
  workspaceDir: string,
  skill: RunManifestSkill,
): Promise<string> {
  const root = frozenSkillsDir(workspaceDir);
  await materializeRunSkills(root, { [skill.name]: skill.contents! });
  return path.join(runSkillsDir(root), skill.name, "SKILL.md");
}

async function resolveStageSkillForRun(
  stage: Pick<StageConfig, "skill">,
  catalog: OperatorCatalog | undefined,
  options: {
    bindingKind: DerivedBindingKind;
    checkoutRoot?: string;
    factoryCwd?: string;
    trustWorkspaceConfig: string[];
    workspaceDir: string;
    frozen?: RunManifestSkill;
  },
): Promise<
  | {
      ok: true;
      skillFilePath?: string;
      skillOrigin?: SkillOrigin;
      skillContents?: Record<string, string>;
    }
  | { ok: false; reason: string }
> {
  const name = stage.skill;
  if (name === undefined) return { ok: true };
  if (options.frozen?.contents !== undefined && Object.keys(options.frozen.contents).length > 0) {
    if (options.frozen.origin === "checkout") {
      const decision = decideWorkspaceConfigTrust({
        bindingKind: bindingKindForOrigin(options.bindingKind),
        projectRoot: options.factoryCwd ?? options.checkoutRoot ?? "",
        trustWorkspaceConfig: options.trustWorkspaceConfig,
        source: "workspace",
      });
      if (!decision.allow) {
        return {
          ok: false,
          reason: decision.code ?? "untrusted_config_origin",
        };
      }
    }
    const skillFilePath = await materializeFrozenSkill(options.workspaceDir, options.frozen);
    return {
      ok: true,
      skillFilePath,
      skillOrigin: options.frozen.origin,
      skillContents: options.frozen.contents,
    };
  }
  if (catalog?.agentDir === undefined) {
    return { ok: false, reason: `Skill "${name}" is not installed` };
  }
  const resolved = await resolveSkillByName(name, {
    cwd: catalog.cwd ?? process.cwd(),
    agentDir: catalog.agentDir,
    runSkillsDir: runSkillsDir(options.workspaceDir),
    ...(options.checkoutRoot !== undefined
      ? { checkoutRoot: options.checkoutRoot }
      : {}),
  });
  if (!resolved) {
    return { ok: false, reason: `Skill "${name}" is not installed` };
  }
  if (resolved.origin === "checkout") {
    const decision = decideWorkspaceConfigTrust({
      bindingKind: bindingKindForOrigin(options.bindingKind),
      projectRoot: options.factoryCwd ?? options.checkoutRoot ?? "",
      trustWorkspaceConfig: options.trustWorkspaceConfig,
      source: "workspace",
    });
    if (!decision.allow) {
      return {
        ok: false,
        reason: decision.code ?? "untrusted_config_origin",
      };
    }
  }
  let skillContents: Record<string, string> | undefined;
  try {
    skillContents = await readSkillPackFiles(resolved.filePath);
  } catch {
    skillContents = undefined;
  }
  return {
    ok: true,
    skillFilePath: resolved.filePath,
    skillOrigin: resolved.origin,
    ...(skillContents !== undefined ? { skillContents } : {}),
  };
}

/** Browser stages get the `browser` skill (run > checkout > host > built-in). A missing skill is not an error. */
async function resolveBrowserSkillFile(
  stage: Pick<StageConfig, "skill" | "browser">,
  catalog: OperatorCatalog | undefined,
  options: Parameters<typeof resolveStageSkillForRun>[2],
): Promise<{ path: string; origin: SkillOrigin } | undefined> {
  if (stage.browser === undefined || stage.skill === BROWSER_SKILL_NAME) {
    return undefined;
  }
  const resolved = await resolveStageSkillForRun(
    { skill: BROWSER_SKILL_NAME },
    catalog,
    options,
  );
  if (resolved.ok && resolved.skillFilePath !== undefined) {
    return { path: resolved.skillFilePath, origin: resolved.skillOrigin ?? "builtin" };
  }
  const builtin = resolveBuiltinSkillFile(BROWSER_SKILL_NAME);
  return builtin !== undefined ? { path: builtin, origin: "builtin" } : undefined;
}

async function resolveAttemptMcpServers(
  allowlist: readonly string[] | undefined,
  factoryCwd: string | undefined,
  artifactsDir: string,
  options: {
    checkoutRoot?: string;
    bindingKind: DerivedBindingKind;
    trustWorkspaceConfig: string[];
    stageEnv?: Record<string, string>;
    stageId?: string;
    declaredSecrets?: readonly string[];
  },
): Promise<{
  servers: ResolvedMcpServers | undefined;
  worker: ResolvedMcpServers | undefined;
  hostLogin: readonly FrozenHostLoginServer[];
  origins: ConfigOriginRecord[];
}> {
  const names = allowlist ?? [];
  if (names.length === 0) {
    return { servers: undefined, worker: undefined, hostLogin: [], origins: [] };
  }
  const env = {
    ...(options.stageEnv ?? {}),
    [STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV]: artifactsDir,
  };
  const stageIdOpt =
    options.stageId !== undefined ? { stageId: options.stageId } : {};
  const bindingKind = bindingKindForOrigin(options.bindingKind);
  const repositoryBound = bindingKind === "repository";

  const finish = async (
    projectRoot: string,
    workspaceSourced: boolean,
    origin: ConfigOriginRecord["origin"],
  ): Promise<{
    servers: ResolvedMcpServers | undefined;
    worker: ResolvedMcpServers | undefined;
    hostLogin: readonly FrozenHostLoginServer[];
    origins: ConfigOriginRecord[];
  }> => {
    await mkdir(artifactsDir, { recursive: true });
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot,
      allowlist: names,
      env,
      ...(workspaceSourced
        ? {
            workspaceSourced: true,
            trustWorkspaceConfig: options.trustWorkspaceConfig,
            trustProjectRoot: factoryCwd ?? projectRoot,
          }
        : { scope: { kind: "stage" as const, secrets: options.declaredSecrets ?? [] } }),
      bindingKind,
      ...stageIdOpt,
    });
    const split = partitionHostLogin(resolution, { bindingKind, workspaceSourced });
    const catalogPath = mcpCatalogPath(projectRoot);
    return {
      servers: Object.keys(resolution.servers).length > 0 ? resolution.servers : undefined,
      worker: Object.keys(split.worker).length > 0 ? split.worker : undefined,
      hostLogin: split.hostLogin,
      origins: names.map((name) => ({
        name,
        origin,
        path: catalogPath,
      })),
    };
  };

  // mcpCatalogExists is true whenever the host catalog is non-empty, so a repository
  // binding must not take that console-merge branch. It resolves the checkout file only.
  if (
    !repositoryBound &&
    factoryCwd !== undefined &&
    (await mcpCatalogExists(factoryCwd, { scope: { kind: "validate" } }))
  ) {
    return finish(factoryCwd, false, "catalog");
  }

  const checkoutRoot = options.checkoutRoot;
  if (
    checkoutRoot !== undefined &&
    (repositoryBound || checkoutRoot !== factoryCwd) &&
    (await mcpCatalogExists(checkoutRoot))
  ) {
    const separateCheckout = factoryCwd === undefined || checkoutRoot !== factoryCwd;
    if (!separateCheckout) {
      return finish(checkoutRoot, false, "catalog");
    }
    return finish(checkoutRoot, true, "workspace");
  }

  throw new StageMcpError(
    `MCP catalog "${MCP_CATALOG_FILENAME}" is missing`,
    "missing_catalog",
  );
}

function verifyCommandOrigins(
  dag: ResolvedPipelineDag,
  stageId: string,
  pipelinePath: string | undefined,
  factoryCwd: string | undefined,
): ConfigOriginRecord[] {
  const completion = dag.nodes.find((node) => node.id === stageId)?.completion;
  const origin = "catalog" as const;
  const records: ConfigOriginRecord[] = [];
  for (const check of completion?.checks ?? []) {
    if (check.type !== "command") continue;
    records.push({
      name: check.id,
      origin,
      ...(pipelinePath !== undefined ? { path: pipelinePath } : {}),
    });
  }
  return records;
}

async function openStageWithOperatorCatalog(
  agent: Pick<StagePort, "openStage">,
  input: Omit<StageRunInput, "skillFilePath">,
  catalog: OperatorCatalog | undefined,
  factoryCwd: string | undefined,
  artifactsDir: string,
  resolveOptions: {
    checkoutRoot?: string;
    bindingKind: DerivedBindingKind;
    trustWorkspaceConfig: string[];
    stageEnv?: Record<string, string>;
    execEnv?: Record<string, string>;
    store: RunStore;
    owner: OwnerScope;
    runId: string;
    pipelinePath?: string;
    dag: ResolvedPipelineDag;
    workspaceDir: string;
  },
): Promise<OpenStageWithOperatorCatalogResult> {
  const manifest = parseRunManifest(
    (await resolveOptions.store.readRunMeta(resolveOptions.owner, resolveOptions.runId)).run_manifest,
  ) as RunManifestV1 | null;
  const stageIdForManifest = input.stageId ?? input.stage.id;
  const frozenStage = manifest?.stages.find((stage) => stage.stage_id === stageIdForManifest);
  const frozenSkill = input.stage.skill !== undefined
    ? manifest?.skills.find((skill) => skill.name === input.stage.skill)
    : undefined;
  const skill = await resolveStageSkillForRun(input.stage, catalog, {
    bindingKind: resolveOptions.bindingKind,
    checkoutRoot: resolveOptions.checkoutRoot,
    factoryCwd,
    trustWorkspaceConfig: resolveOptions.trustWorkspaceConfig,
    workspaceDir: resolveOptions.workspaceDir,
    ...(frozenSkill !== undefined ? { frozen: frozenSkill } : {}),
  });
  if (!skill.ok) return skill;
  const frozenBrowser = manifest?.skills.find((entry) => entry.name === BROWSER_SKILL_NAME);
  const browserSkill = await resolveBrowserSkillFile(
    input.stage,
    catalog,
    {
      bindingKind: resolveOptions.bindingKind,
      checkoutRoot: resolveOptions.checkoutRoot,
      factoryCwd,
      trustWorkspaceConfig: resolveOptions.trustWorkspaceConfig,
      workspaceDir: resolveOptions.workspaceDir,
      ...(frozenBrowser !== undefined ? { frozen: frozenBrowser } : {}),
    },
  );
  let resolvedMcpServers: ResolvedMcpServers | undefined;
  let workerMcpServers: ResolvedMcpServers | undefined;
  let hostLogin: readonly FrozenHostLoginServer[] = [];
  const origins: ConfigOriginRecord[] = [];
  try {
    const mcp = await resolveAttemptMcpServers(
      input.stage.mcp,
      factoryCwd,
      artifactsDir,
      {
        checkoutRoot: resolveOptions.checkoutRoot,
        bindingKind: resolveOptions.bindingKind,
        trustWorkspaceConfig: resolveOptions.trustWorkspaceConfig,
        stageEnv: resolveOptions.stageEnv,
        stageId: input.stageId,
        declaredSecrets: (input.stage.secrets ?? []).map((d) => d.name),
      },
    );
    resolvedMcpServers = mcp.servers;
    workerMcpServers = mcp.worker;
    hostLogin = mcp.hostLogin;
    origins.push(...mcp.origins);
    if (frozenStage !== undefined && frozenStage.mcp_servers.length > 0) {
      if (resolvedMcpServers !== undefined) {
        resolvedMcpServers = reuseFrozenMcpSetup(resolvedMcpServers, frozenStage.mcp_servers);
      }
      if (workerMcpServers !== undefined) {
        workerMcpServers = reuseFrozenMcpSetup(workerMcpServers, frozenStage.mcp_servers);
      }
    }
  } catch (err) {
    if (err instanceof StageMcpError) {
      return {
        ok: false,
        reason:
          err.code === "untrusted_config_origin" ? err.code : err.message,
      };
    }
    throw err;
  }
  origins.push(
    ...verifyCommandOrigins(
      resolveOptions.dag,
      input.stageId ?? input.stage.id,
      resolveOptions.pipelinePath,
      factoryCwd,
    ),
  );
  if (origins.length > 0) {
    await resolveOptions.store.appendConfigOrigins(resolveOptions.owner, resolveOptions.runId, origins);
  }
  if (resolvedMcpServers !== undefined) {
    const mcpSecrets = collectMcpEnvNamedSecrets(resolvedMcpServers);
    if (mcpSecrets.length > 0) {
      registerNamedSecrets(mcpSecrets);
    }
    const originMap = new Map(
      origins
        .filter((o) => o.name.length > 0)
        .map((o) => [o.name, o.origin] as const),
    );
    const mcpServers = redactMcpServers(
      resolvedMcpServers,
      [...getNamedSecrets(), ...mcpSecrets],
      originMap,
    );
    await patchRunManifest(
      resolveOptions.store,
      resolveOptions.owner,
      resolveOptions.runId,
      (m) => withStageMcpServers(m, stageIdForManifest, mcpServers),
      [...getNamedSecrets(), ...mcpSecrets],
    ).catch(() => null);
  }
  if (skill.skillOrigin !== undefined && skill.skillFilePath !== undefined) {
    const skillName = input.stage.skill;
    if (skillName !== undefined) {
      const contents = skill.skillContents;
      const packed = contents !== undefined ? digestSkillFiles(contents) : undefined;
      await patchRunManifest(resolveOptions.store, resolveOptions.owner, resolveOptions.runId, (m) =>
        withSkillEntry(m, {
          name: skillName,
          origin: skill.skillOrigin!,
          digest: packed?.digest ?? `sha256:${skillName}`,
          files: packed?.files ?? ["SKILL.md"],
          ...(contents !== undefined ? { contents } : {}),
        }),
      ).catch(() => null);
    }
  }
  if (browserSkill !== undefined) {
    try {
      const contents = await readSkillPackFiles(browserSkill.path);
      const packed = digestSkillFiles(contents);
      await patchRunManifest(resolveOptions.store, resolveOptions.owner, resolveOptions.runId, (m) =>
        withSkillEntry(m, {
          name: BROWSER_SKILL_NAME,
          origin: browserSkill.origin,
          digest: packed.digest,
          files: packed.files,
          contents,
        }),
      ).catch(() => null);
    } catch {
      // A missing browser skill pack is not an error.
    }
  }
  let loginCheck: Awaited<ReturnType<typeof readStageLoginCheck>>;
  const humanLogin = isHumanLoginStage(
    resolveOptions.dag,
    input.stage.id,
    input.stage.browser,
  );
  if (input.stage.browser?.check !== undefined && !humanLogin) {
    loginCheck = await readStageLoginCheck(
      resolveOptions.workspaceDir,
      stageIdForManifest,
    );
    if (loginCheck === undefined) {
      return { ok: false, reason: "browser login check result is missing" };
    }
  }
  const stageHandoff =
    input.stage.browser !== undefined
      ? await stageGateHandoff({
          runDir: resolveOptions.workspaceDir,
          runId: resolveOptions.runId,
          stageId: input.stage.id,
          dirStageId: stageIdForManifest,
        })
      : undefined;
  const humanLoginHandoff = humanLogin ? stageHandoff : undefined;
  const inOwnBrowser =
    !humanLogin && stageHandoff?.kind === "local_window" && stageHandoff.window === "own_browser";
  freezeHostLoginServers(
    hostLoginAttemptKey({
      runId: input.runId,
      stageId: input.stageId ?? input.stage.id,
      attempt: input.roots.attempt,
    }),
    hostLogin,
  );
  try {
    const opened = Effect.runSyncExit(
      Effect.gen(function* () {
        const stagePort = yield* StagePortService;
        return yield* stagePort.open({
          ...input,
          ...(factoryCwd !== undefined ? { projectRoot: factoryCwd } : {}),
          stage: {
            ...input.stage,
            ...(frozenStage?.model.resolved !== undefined ? { model: frozenStage.model.resolved } : {}),
            system_prompt: `${stampStagePromptArtifactsDir(
              input.stage.system_prompt,
              artifactsDir,
            )}${loginCheck !== undefined ? `\n\n${loginCheckPromptBlock(loginCheck)}` : ""}${inOwnBrowser ? `\n\n${ownBrowserPromptBlock()}` : ""}${humanLogin ? `\n\n${humanLoginPromptBlock(input.stage.browser?.login_url ?? input.stage.browser?.check?.url, humanLoginHandoff?.kind === "live_view" ? "live_view" : humanLoginHandoff?.kind === "local_window" && humanLoginHandoff.window === "own_browser" ? "own_browser" : "local_window")}` : ""}`,
            ...(loginCheck !== undefined
              ? {
                  pre_emit_checks: [
                    ...(input.stage.pre_emit_checks ?? []),
                    {
                      id: "browser_login_check",
                      type: "browser_login_check" as const,
                      state: loginCheck.state,
                      logged_in: loginCheck.logged_in,
                      url: loginCheck.url,
                    },
                  ],
                }
              : {}),
          },
          ...(skill.skillFilePath !== undefined
            ? { skillFilePath: skill.skillFilePath }
            : {}),
          ...(browserSkill !== undefined
            ? { browserSkillFilePath: browserSkill.path }
            : {}),
          ...(frozenStage?.model.thinking_level !== undefined
            ? { frozenThinkingLevel: frozenStage.model.thinking_level }
            : {}),
          ...(stageBrowserEnvOf(resolveOptions.stageEnv) !== undefined
            ? { browserEnv: stageBrowserEnvOf(resolveOptions.stageEnv)! }
            : {}),
          ...(resolveOptions.execEnv !== undefined
            ? { execEnv: resolveOptions.execEnv }
            : {}),
          ...(workerMcpServers !== undefined ? { resolvedMcpServers: workerMcpServers } : {}),
          onResolvedModel: async (info) => {
            await patchRunManifest(
              resolveOptions.store,
              resolveOptions.owner,
              resolveOptions.runId,
              (m) =>
                withStageResolvedModel(m, info.stageId, {
                  model: info.model,
                  ...(info.thinkingLevel !== undefined
                    ? { thinkingLevel: info.thinkingLevel }
                    : {}),
                }),
            ).catch(() => null);
          },
        });
      }).pipe(Effect.provide(stagePortFromInstance(agent))),
    );
    if (Exit.isFailure(opened)) {
      throw Cause.squash(opened.cause);
    }
    const handle = opened.value;
    return { ok: true, handle };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function assertPriorsMatchCloneInput(
  cloneInputSchema: unknown | undefined,
  childId: string,
  priorResult: Extract<ResolvePriorEnvelopeResult, { ok: true }>,
  task: TaskFile,
  skipCloneAssignment: boolean,
): { ok: true } | { ok: false; reason: string } {
  if (cloneInputSchema === undefined) return { ok: true };
  if (skipCloneAssignment) return { ok: true };
  try {
    if (priorResult.priorEnvelopesByStage !== undefined) {
      for (const value of Object.values(priorResult.priorEnvelopesByStage)) {
        const envelopes = Array.isArray(value) ? value : [value];
        for (const envelope of envelopes) {
          if (envelope.status !== "success") continue;
          assertPriorInputPayload(envelope, cloneInputSchema, childId);
        }
      }
      return { ok: true };
    }
    if (priorResult.joinPriors !== undefined) {
      for (const envelope of priorResult.joinPriors) {
        if (envelope.status !== "success") continue;
        assertPriorInputPayload(envelope, cloneInputSchema, childId);
      }
      return { ok: true };
    }
    if (priorResult.prior !== null) {
      assertPriorInputPayload(priorResult.prior, cloneInputSchema, childId);
      return { ok: true };
    }
    const details = payloadInstanceMismatch(task.input ?? {}, cloneInputSchema);
    if (details !== undefined) {
      return {
        ok: false,
        reason: `task input does not match io.input.schema for ${childId}: ${details}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveAttemptRoots(input: StageAttemptOpenInput, stageId: string): StageRoots {
  const baseRoots =
    input.roots ??
    (input.workerRoots
      ? rootsForStageWorker(
          input.workspaceDir,
          stageId,
          input.stage.model,
          input.checkoutRoot,
          input.attemptCtx,
        )
      : buildStageRoots(
          input.workspaceDir,
          stageId,
          input.checkoutRoot,
          input.attemptCtx,
        ));
  return input.factoryCwd !== undefined
    ? withResolvedAuthPath(baseRoots, input.factoryCwd)
    : baseRoots;
}

function evidencePreview(evidence: Record<string, unknown> | undefined): string | undefined {
  if (evidence === undefined) return undefined;
  try {
    const text = JSON.stringify(evidence);
    return text.length <= 4_000 ? text : `${text.slice(0, 4_000)}…`;
  } catch {
    return "Verification evidence could not be serialized.";
  }
}

async function repairContextForAttempt(
  input: StageAttemptOpenInput,
  stageId: string,
  attempt: number,
): Promise<StageRepairContext | undefined> {
  if (attempt <= 1) return undefined;
  const recovery = input.dag.nodes.find((node) => node.id === stageId)?.recovery;
  if (recovery?.mode !== "repair" && recovery?.mode !== "manual") {
    return undefined;
  }
  const events = await input.store.listStageEvents(input.owner, input.runId, stageId, attempt);
  const guidance = events
    .slice()
    .reverse()
    .find((event) => event.event === "manual_recovery_requested")?.guidance;
  if (recovery.mode === "manual" && typeof guidance !== "string") {
    return undefined;
  }
  const failed = (await input.store.listVerificationCheckResults(
    input.owner,
    input.runId,
    stageId,
    attempt - 1,
  )).filter((check) => check.status === "failed");
  return {
    prior_attempt: attempt - 1,
    ...(typeof guidance === "string" && guidance.trim() !== ""
      ? { operator_guidance: guidance.trim() }
      : {}),
    ...(recovery.include_failed_checks !== false
      ? {
          failed_checks: failed.map((check) => {
            const preview = evidencePreview(check.evidence);
            return {
              id: check.check_id,
              type: check.check_type,
              ...(preview !== undefined ? { evidence_preview: preview } : {}),
            };
          }),
        }
      : {}),
  };
}

export async function openStageAttempt(
  input: StageAttemptOpenInput,
): Promise<StageAttemptOpenResult> {
  const stageId = input.stageId ?? input.stage.id;
  const definitionId = input.stage.id;
  const completedEnvelopes =
    input.completedEnvelopes ??
    (await buildCompletedEnvelopesFromRun(
      input.store,
      input.owner,
      input.runId,
      undefined,
      input.dag,
    ));
  const assigned = assignment(
    input.dag,
    stageId,
    definitionId,
    completedEnvelopes,
  );
  const priorResult =
    assigned ??
    (await resolvePriorEnvelope({
      dag: input.dag,
      stageId,
      completedEnvelopes,
      store: input.store,
      owner: input.owner,
      runId: input.runId,
    }));
  if (!priorResult.ok) return priorResult;

  const priorInput = assertPriorsMatchCloneInput(
    input.stage.clone_input_schema,
    stageId,
    priorResult,
    input.task,
    false,
  );
  if (!priorInput.ok) return priorInput;

  const roots = resolveAttemptRoots(input, stageId);
  const attempt = input.attemptCtx?.attempt ?? 1;
  const streamLogPath = attemptStreamLogPath(input.workspaceDir, stageId, attempt);
  const streamWriter = input.streamLogWriterFactory
    ? input.streamLogWriterFactory(streamLogPath)
    : createStageStreamLogWriter(
        streamLogPath,
        input.stage.browser !== undefined ? { redact: redactBrowserSecrets } : {},
      );
  const resumeToken =
    input.resumeToken ??
    resumeSessionFilePath(input.workspaceDir, stageId, attempt);

  const forkEmitContext = resolveForkEmitContext(input.dag, definitionId);
  const snapshot = input.dag as RunPipelineDagSnapshot;
  const cloneEmitContext = resolveCloneEmitContext(input.dag, definitionId, {
    ...(snapshot.clone_input_schema !== undefined
      ? { successorCloneInputSchemas: snapshot.clone_input_schema }
      : {}),
  });
  const completionContract = input.dag.nodes.find(
    (node) => node.id === stageId,
  )?.completion;
  const runtimeNode = input.dag.nodes.find((node) => node.id === stageId);
  const isDynamicCloneInstance =
    runtimeNode?.definition_id !== undefined &&
    runtimeNode.definition_id !== runtimeNode.id;
  const feedbackLoopEmitContext = isDynamicCloneInstance
    ? undefined
    : runtimeNode?.feedback_loop;
  const repairContext = await repairContextForAttempt(input, stageId, attempt);
  const readQaTrail = createAttemptQaTrailReader(
    input.store,
    input.owner,
    input.runId,
    stageId,
    attempt,
  );

  const meta = await input.store.readRunMeta(input.owner, input.runId);
  const publishOptIn = input.stage.artifacts?.publish === true;
  const publishContext: SessionPublishContext | undefined = publishOptIn
    ? {
        owner: { kind: "stage", pipeline: meta.pipeline_id, stage: input.stage.id },
        ownerScope: ownerScope(meta.ownerScope),
        ...(input.factoryCwd !== undefined ? { projectRoot: input.factoryCwd } : {}),
        source: { runId: input.runId, stageId, attempt },
      }
    : undefined;
  let publishArtifact: StageRunInput["publishArtifact"];
  let publishedArtifactIds: StageRunInput["publishedArtifactIds"];
  if (publishContext) {
    if (process.env.SF_STAGE_WORKER === "1") {
      publishArtifact = workerPublishArtifact;
      publishedArtifactIds = workerPublishedIds;
    } else {
      const artifacts = input.artifacts ?? createArtifactHostServices();
      const artifactStore = hostArtifactStore(input.store, artifacts);
      const stores = artifactStore ? artifactPublishStores(input.store, artifactStore, artifacts) : undefined;
      const roots = stores ? await catalogRootsForArtifacts(input.store, input.owner) : [];
      publishArtifact = (body) => {
        if (!stores) {
          return Promise.reject(new SessionPublishError("artifact.invalid_shape", "artifact publish is not available"));
        }
        return publishSessionArtifact(
          { stores, roots, catalog: artifacts.catalog, programs: artifacts.programs },
          publishContext,
          body,
        );
      };
      publishedArtifactIds = async () => {
        if (!stores) {
          throw new SessionPublishError("artifact.invalid_shape", "published artifacts cannot be verified");
        }
        return listPublishedIdsForAttempt(stores, publishContext.ownerScope, { runId: input.runId, stageId, attempt });
      };
    }
  }
  const bindingKind =
    input.bindingKind ?? bindingKindFromMeta(meta);
  const trustWorkspaceConfig = resolveTrustWorkspaceConfig(
    input.trustWorkspaceConfig,
  );

  const hostEmail =
    process.env.SF_STAGE_WORKER !== "1" && input.stage.email?.length
      ? (input.email ?? createEmailHost(input.factoryCwd ?? process.cwd()))
      : undefined;
  if (hostEmail) {
    try { validateStageEmailAccounts(hostEmail.accounts, input.stage); }
    catch (error) {
      if (error instanceof EmailError) return { ok: false, reason: error.code };
      throw error;
    }
  }
  const hostChannels =
    process.env.SF_STAGE_WORKER !== "1" && input.stage.channels?.length
      ? (input.channelHost ?? createChannelHost(input.factoryCwd ?? process.cwd(), { owner: ownerScope(meta.ownerScope) }))
      : undefined;
  if (hostChannels) {
    try { validateStageChannelConnections(hostChannels, input.stage); }
    catch (error) {
      if (error instanceof ChannelError) return { ok: false, reason: error.code };
      throw error;
    }
  }
  const stageMemory = input.stage.memories?.length
    ? process.env.SF_STAGE_WORKER === "1"
      ? await workerMemoryForStage(input.stage.memories)
      : await bindStageMemory(memoryHostFor(process.env, () => input.owner, input.memories), input.stage.memories)
    : undefined;
  const opened = await openStageWithOperatorCatalog(
    input.agent,
    {
      roots,
      owner: ownerScope(meta.ownerScope),
      stage: input.stage,
      stageId,
      runId: input.runId,
      task: input.task,
      priorEnvelope: priorResult.prior,
      ...(priorResult.joinPriors !== undefined
        ? { priorEnvelopes: priorResult.joinPriors }
        : {}),
      ...(priorResult.priorEnvelopesByStage !== undefined
        ? { priorEnvelopesByStage: priorResult.priorEnvelopesByStage }
        : {}),
      resumeToken,
      email: input.stage.email?.length ? (process.env.SF_STAGE_WORKER === "1" ? workerStageEmail()
        : stageEmail(hostEmail!.mailbox, input.stage, input.runId, { workspaceDir: input.workspaceDir, attempt })) : undefined,
      ...(input.stage.channels?.length ? {
        channels: process.env.SF_STAGE_WORKER === "1" ? workerStageChannels()
          : stageChannels(hostChannels!, input.stage, input.runId),
      } : {}),
      ...(stageMemory
        ? { memory: stageMemory, memoryPrompt: await memoryPrompt(stageMemory) }
        : {}),
      ...(input.sessionMode !== undefined ? { sessionMode: input.sessionMode } : {}),
      onActivity: (event) => {
        const browserScrubbed =
          input.stage.browser !== undefined
            ? redactBrowserActivityEvent(event)
            : event;
        input.onActivity?.(redactActivityEvent(browserScrubbed));
        void streamWriter.flush();
      },
      onAssistantTextDelta: streamWriter.onDelta,
      forkEmitContext,
      cloneEmitContext,
      ...(feedbackLoopEmitContext !== undefined ? { feedbackLoopEmitContext } : {}),
      ...(input.feedbackLoopContext !== undefined
        ? { feedbackLoopContext: input.feedbackLoopContext }
        : {}),
      ...(completionContract !== undefined ? { completionContract } : {}),
      ...(repairContext !== undefined ? { repairContext } : {}),
      readQaTrail,
      ...(publishArtifact !== undefined ? { publishArtifact } : {}),
      ...(publishedArtifactIds !== undefined ? { publishedArtifactIds } : {}),
      ...(input.stage.timeout_ms !== undefined
        ? { timeoutMs: input.stage.timeout_ms }
        : {}),
      stallTimeoutMs: resolveStageStallTimeoutMs(),
    },
    input.operatorCatalog,
    input.factoryCwd,
    attemptArtifactsDir(input.workspaceDir, stageId, attempt),
    {
      checkoutRoot: input.checkoutRoot ?? meta.checkout_root,
      bindingKind,
      trustWorkspaceConfig,
      stageEnv: input.stageEnv,
      ...(input.execEnv !== undefined ? { execEnv: input.execEnv } : {}),
      store: input.store,
      owner: input.owner,
      runId: input.runId,
      pipelinePath: meta.pipeline_path,
      dag: input.dag,
      workspaceDir: input.workspaceDir,
    },
  );
  if (!opened.ok) return opened;
  return {
    ok: true,
    handle: opened.handle,
    roots,
    prior: priorResult.prior,
    ...(input.stageEnv !== undefined ? { stageEnv: input.stageEnv } : {}),
  };
}

function stageBrowserEnvOf(env: Record<string, string> | undefined): Record<string, string> | undefined {
  const entries = Object.entries(env ?? {}).filter(([name]) => name.startsWith("AGENT_BROWSER_"));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
