import { isConfinedOwner, runWithOwner } from "../owner/context.js";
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
import { runSkillsDir } from "./runSkills.js";
import {
  loadSkillSnapshot,
  materializeSkillSnapshot,
  packSkill,
  saveSkillSnapshot,
} from "./skillSnapshot.js";
import { readPinnedRevision } from "./runRevision.js";
import {
  freezeHostLoginServers,
  hostLoginAttemptKey,
  type FrozenHostLoginServer,
} from "../config/hostLoginMcp.js";
import {
  MCP_CATALOG_FILENAME,
  STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV,
  StageMcpError,
  type McpSetup,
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
  parseRunManifest,
  patchRunManifest,
  redactMcpServers,
  withSkillEntry,
  withStageMcpServers,
  withStageResolvedModel,
  type RunManifestSkill,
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

type SkillResolveOptions = {
  bindingKind: DerivedBindingKind;
  checkoutRoot?: string;
  factoryCwd?: string;
  trustWorkspaceConfig: string[];
  workspaceDir: string;
};

function checkoutSkillRefusal(origin: SkillOrigin, options: SkillResolveOptions): string | undefined {
  if (origin !== "checkout") return undefined;
  const decision = decideWorkspaceConfigTrust({
    bindingKind: bindingKindForOrigin(options.bindingKind),
    projectRoot: options.factoryCwd ?? options.checkoutRoot ?? "",
    trustWorkspaceConfig: options.trustWorkspaceConfig,
    source: "workspace",
  });
  return decision.allow ? undefined : decision.code ?? "untrusted_config_origin";
}

/** The skill as installed now (run > checkout > host > built-in). */
async function findInstalledSkill(
  name: string,
  catalog: OperatorCatalog | undefined,
  options: SkillResolveOptions,
): Promise<{ filePath: string; origin: SkillOrigin } | undefined> {
  const resolved = catalog?.agentDir === undefined
    ? undefined
    : await resolveSkillByName(name, {
        cwd: catalog.cwd ?? process.cwd(),
        agentDir: catalog.agentDir,
        runSkillsDir: runSkillsDir(options.workspaceDir),
        ...(options.checkoutRoot !== undefined ? { checkoutRoot: options.checkoutRoot } : {}),
      });
  if (resolved) return { filePath: resolved.filePath, origin: resolved.origin };
  if (name !== BROWSER_SKILL_NAME) return undefined;
  const builtin = resolveBuiltinSkillFile(BROWSER_SKILL_NAME);
  return builtin !== undefined ? { filePath: builtin, origin: "builtin" } : undefined;
}

function isFrozenEntry(skill: RunManifestSkill): boolean {
  return skill.snapshot !== undefined || skill.unfrozen !== undefined;
}

/**
 * Snapshot every skill the run's stages name, at the first stage that opens, so a later
 * stage reads what was installed then. Returns the names this call recorded.
 */
async function freezeRunSkills(input: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  stage: Pick<StageConfig, "skill" | "browser">;
  catalog: OperatorCatalog | undefined;
  options: SkillResolveOptions;
}): Promise<Set<string>> {
  const recorded = new Set<string>();
  const meta = await input.store.readRunMeta(input.owner, input.runId);
  const manifest = parseRunManifest(meta.run_manifest);
  if (manifest === null) return recorded;
  const pinned = await readPinnedRevision(input.store, meta);
  const names = new Set<string>();
  for (const stage of [input.stage, ...(pinned?.revision.compiled.loaded.stages ?? [])]) {
    if (stage.skill !== undefined) names.add(stage.skill);
    if (stage.browser !== undefined) names.add(BROWSER_SKILL_NAME);
  }
  for (const name of names) {
    const prior = manifest.skills.find((skill) => skill.name === name);
    // Entries without a snapshot that are not from the start request predate frozen skills.
    if (prior !== undefined && (isFrozenEntry(prior) || prior.origin !== "run")) continue;
    const found = await findInstalledSkill(name, input.catalog, input.options);
    if (found === undefined || checkoutSkillRefusal(found.origin, input.options) !== undefined) continue;
    const packed = await packSkill(found.filePath, getNamedSecrets());
    if (prior !== undefined && prior.digest !== packed.fullDigest) continue;
    const frozen: Partial<RunManifestSkill> = {
      ...(packed.pack !== undefined
        ? { snapshot: await saveSkillSnapshot(input.options.workspaceDir, packed.pack) }
        : { unfrozen: packed.unfrozen! }),
      ...(packed.omitted.length > 0 ? { omitted: packed.omitted } : {}),
    };
    await patchRunManifest(input.store, input.owner, input.runId, (current) => {
      const existing = current.skills.find((skill) => skill.name === name);
      if (existing !== undefined && isFrozenEntry(existing)) return current;
      recorded.add(name);
      return withSkillEntry(current, {
        ...(existing ?? { name, origin: found.origin, digest: packed.digest, files: packed.files }),
        ...frozen,
      });
    });
  }
  return recorded;
}

async function resolveStageSkillForRun(
  name: string,
  catalog: OperatorCatalog | undefined,
  options: SkillResolveOptions & {
    frozen?: RunManifestSkill;
    recordedNow: boolean;
    scope: string;
  },
): Promise<{ ok: true; skillFilePath: string } | { ok: false; reason: string }> {
  const { frozen } = options;
  const installed = await findInstalledSkill(name, catalog, options);
  const useInstalled = (): { ok: true; skillFilePath: string } | { ok: false; reason: string } => {
    if (installed === undefined) return { ok: false, reason: `Skill "${name}" is not installed` };
    const refusal = checkoutSkillRefusal(installed.origin, options);
    return refusal === undefined
      ? { ok: true, skillFilePath: installed.filePath }
      : { ok: false, reason: refusal };
  };
  if (frozen === undefined || !isFrozenEntry(frozen) || options.recordedNow) return useInstalled();
  const refusal = checkoutSkillRefusal(frozen.origin, options);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const pack = frozen.snapshot !== undefined
    ? await loadSkillSnapshot(options.workspaceDir, frozen.snapshot)
    : undefined;
  if (pack !== undefined) {
    return {
      ok: true,
      skillFilePath: await materializeSkillSnapshot({
        workspaceDir: options.workspaceDir,
        scope: options.scope,
        name,
        pack,
        omitted: frozen.omitted ?? [],
        ...(installed !== undefined ? { currentSkillFile: installed.filePath } : {}),
      }),
    };
  }
  if (installed !== undefined) {
    const current = await packSkill(installed.filePath, getNamedSecrets());
    if (current.digest === frozen.digest || current.fullDigest === frozen.digest) return useInstalled();
  }
  return {
    ok: false,
    reason: `Skill "${name}" changed after the run started and has no usable snapshot (${frozen.unfrozen ?? "the snapshot is missing or altered"})`,
  };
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
    pinnedSetups?: Readonly<Record<string, McpSetup>>;
  },
): Promise<{
  servers: ResolvedMcpServers | undefined;
  worker: ResolvedMcpServers | undefined;
  hostLogin: readonly FrozenHostLoginServer[];
  claudeRefused: readonly string[];
  origins: ConfigOriginRecord[];
  setups: Record<string, McpSetup>;
}> {
  const names = allowlist ?? [];
  if (names.length === 0) {
    return { servers: undefined, worker: undefined, hostLogin: [], claudeRefused: [], origins: [], setups: {} };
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
    claudeRefused: readonly string[];
    origins: ConfigOriginRecord[];
    setups: Record<string, McpSetup>;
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
      ...(options.pinnedSetups !== undefined ? { pinnedSetups: options.pinnedSetups } : {}),
    });
    const split = await partitionHostLogin(resolution, { bindingKind, workspaceSourced });
    const catalogPath = mcpCatalogPath(projectRoot);
    return {
      servers: Object.keys(resolution.servers).length > 0 ? resolution.servers : undefined,
      worker: Object.keys(split.worker).length > 0 ? split.worker : undefined,
      hostLogin: split.hostLogin,
      claudeRefused: split.claudeRefused,
      origins: names.map((name) => ({
        name,
        origin,
        path: catalogPath,
      })),
      setups: resolution.setups ?? {},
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
  const stageIdForManifest = input.stageId ?? input.stage.id;
  const skillOptions: SkillResolveOptions = {
    bindingKind: resolveOptions.bindingKind,
    checkoutRoot: resolveOptions.checkoutRoot,
    factoryCwd,
    trustWorkspaceConfig: resolveOptions.trustWorkspaceConfig,
    workspaceDir: resolveOptions.workspaceDir,
  };
  const recordedSkills = await freezeRunSkills({
    store: resolveOptions.store,
    owner: resolveOptions.owner,
    runId: resolveOptions.runId,
    stage: input.stage,
    catalog,
    options: skillOptions,
  });
  const manifest = parseRunManifest(
    (await resolveOptions.store.readRunMeta(resolveOptions.owner, resolveOptions.runId)).run_manifest,
  );
  const frozenStage = manifest?.stages.find((stage) => stage.stage_id === stageIdForManifest);
  const openSkill = (name: string) => {
    const frozen = manifest?.skills.find((skill) => skill.name === name);
    return resolveStageSkillForRun(name, catalog, {
      ...skillOptions,
      ...(frozen !== undefined ? { frozen } : {}),
      recordedNow: recordedSkills.has(name),
      scope: `${stageIdForManifest}/${input.roots.attempt ?? 1}`,
    });
  };
  let skillFilePath: string | undefined;
  if (input.stage.skill !== undefined) {
    const skill = await openSkill(input.stage.skill);
    if (!skill.ok) return skill;
    skillFilePath = skill.skillFilePath;
  }
  // Browser stages also get the `browser` skill. A missing one is not an error.
  let browserSkillFilePath: string | undefined;
  if (input.stage.browser !== undefined && input.stage.skill !== BROWSER_SKILL_NAME) {
    const browser = await openSkill(BROWSER_SKILL_NAME);
    if (browser.ok) browserSkillFilePath = browser.skillFilePath;
  }
  let resolvedMcpServers: ResolvedMcpServers | undefined;
  let mcpSetups: Record<string, McpSetup> = {};
  let workerMcpServers: ResolvedMcpServers | undefined;
  let hostLogin: readonly FrozenHostLoginServer[] = [];
  let claudeRefused: readonly string[] = [];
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
        pinnedSetups: Object.fromEntries(
          (frozenStage?.mcp_servers ?? []).flatMap((server) =>
            server.setup !== undefined ? [[server.name, server.setup]] : [],
          ),
        ),
      },
    );
    resolvedMcpServers = mcp.servers;
    workerMcpServers = mcp.worker;
    hostLogin = mcp.hostLogin;
    claudeRefused = mcp.claudeRefused;
    mcpSetups = mcp.setups;
    origins.push(...mcp.origins);
  } catch (err) {
    if (err instanceof StageMcpError) {
      return {
        ok: false,
        reason:
          err.code === "untrusted_config_origin"
            ? err.code
            : err.code === "mcp_setup_changed"
              ? `${err.code}: ${err.message}`
              : err.message,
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
    ).map((server) =>
      mcpSetups[server.name] !== undefined ? { ...server, setup: mcpSetups[server.name] } : server,
    );
    await patchRunManifest(
      resolveOptions.store,
      resolveOptions.owner,
      resolveOptions.runId,
      (m) => withStageMcpServers(m, stageIdForManifest, mcpServers),
      [...getNamedSecrets(), ...mcpSecrets],
    );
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
    claudeRefused,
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
            ...(frozenStage?.model.ref !== undefined ? { model: frozenStage.model.ref } : {}),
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
          ...(skillFilePath !== undefined ? { skillFilePath } : {}),
          ...(browserSkillFilePath !== undefined ? { browserSkillFilePath } : {}),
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
                  ...(info.ref !== undefined ? { ref: info.ref } : {}),
                  ...(info.thinkingLevel !== undefined
                    ? { thinkingLevel: info.thinkingLevel }
                    : {}),
                }),
            );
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

  // The Host's email accounts are its owner's alone.
  if (input.stage.email?.length && runWithOwner(ownerScope(meta.ownerScope), isConfinedOwner)) {
    return { ok: false, reason: "EMAIL_UNAUTHORIZED" };
  }
  const hostEmail =
    process.env.SF_STAGE_WORKER !== "1" && input.stage.email?.length
      ? (input.email ?? createEmailHost(input.factoryCwd ?? process.cwd(), ownerScope(meta.ownerScope)))
      : undefined;
  if (hostEmail) {
    try { validateStageEmailAccounts(await hostEmail.accounts.open(), input.stage); }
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
    try { validateStageChannelConnections(await hostChannels.open(), input.stage); }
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
