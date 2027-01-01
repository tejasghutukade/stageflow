import type { ProviderErrorDetail } from "../types/providerError.js";
import * as childProcess from "node:child_process";
import type { MemoryStorePort } from "../memory/store.js";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Effect, Exit, Fiber, Semaphore } from "effect";
import { runEffect } from "../effect/runEffect.js";
import {
  logger as rootLogger,
  resolveLogMaxLineBytes,
  type Logger,
} from "../logging/logger.js";
import { isCursorModelRef, readCursorApiKey } from "../agent/cursorProvider.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { isConfinedOwner, runWithOwner, servingHostOwnerId } from "../owner/context.js";
import { BROWSER_ENV_PREFIX } from "../browser/browserHost.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { PI_HOME_AUTH_PATH_ENV, sfOwnedAuthPath } from "./credentialBinding.js";
import { redactString } from "../logging/redact.js";
import { getNamedSecrets } from "../logging/namedSecrets.js";
import {
  readMaxActiveStageProcesses,
} from "./stageConcurrency.js";
import { getContainerLimits } from "./containerLimits.js";
import {
  buildStageEnvironment,
  isAmbientBlockedEnv,
  isForeverDeniedSecret,
  type ResolvedStageGrants,
} from "./stageEnvironment.js";
import { ensureStageCacheDirs } from "./stageCacheEnv.js";
import {
  SF_WORKER_HOST_OWNER,
  SF_STAGE_WORKER,
  STAGE_WORKER_EXIT,
  type StageWorkerResult,
} from "./stageWorkerProtocol.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import type { StageBuiltinToolName } from "../tools/stageToolNames.js";
import { createArtifactHostServices, type ArtifactHostServices } from "../artifacts/bindingQuery.js";
import { createEmailHost, emailWorkerEnvironment, stageEmail, validateStageEmailAccounts, type EmailHost } from "../email/host.js";
import { ChannelError } from "../channels/errors.js";
import { isCapabilityDisabledByHost } from "../server/hostCapabilities.js";
import { channelFault, channelsWorkerEnvironment, createChannelHost, stageChannels, validateStageChannelConnections, type ChannelHost, type ChannelSendInput } from "../channels/host.js";
import { MemoryError, memoryHostFor } from "../memory/host.js";
import { isMemoryVerb, runMemoryRequest } from "../memory/access.js";
import { EmailError, type SendEmailInput, type ReplyToEmailInput, type SearchEmailsInput, type EmailMessageRef, type DownloadEmailAttachmentInput } from "../email/port.js";
import type { StageConfig } from "../types/stage.js";
import {
  overlayStageBindingEnv,
  type DerivedBindingKind,
} from "./stageRoots.js";
import { createFunctionInvoker, FunctionInvoker } from "../functions/invoke.js";
import {
  handleStageFunctionMessage,
  isStageFunctionMessage,
  type StageFunctionHost,
} from "../functions/workerIpc.js";
import { resolveStageFunctionGrants } from "./stageFunctionChecks.js";
import { classifyParentHostLogin, serveStageMcpCall, serveStageMcpList } from "./stageMcpHost.js";
import { isStageMcpMessage, stageMcpCallBody } from "./stageMcpWorker.js";
import { catalogRootsForArtifacts } from "../artifacts/projectScope.js";
import {
  SessionPublishError,
  artifactWorkerFault,
  assertWorkerPublishInput,
  decodeWorkerPublishBytes,
  isArtifactWorkerMessage,
  listPublishedIdsForAttempt,
  publishSessionArtifact,
  type ArtifactWorkerPublishInput,
  type SessionPublishContext,
} from "../artifacts/sessionPublish.js";
import { artifactPublishStores, createRunStore, hostArtifactStore } from "../runstore/createStore.js";
import type { RunStore } from "../runstore/port.js";

export type StageLaunchInput = {
  runId: string;
  stageId: string;
  rootDir: string;
  workspaceDir?: string;
  mode?:
    | "run"
    | "resume"
    | "feedback_resume"
    | "new_session"
    | "timeout_resume";
  resumeAnswer?: unknown;
  attempt?: number;
  sessionFilePath?: string;
  operatorCatalog?: OperatorCatalog;
  factoryCwd?: string;
  stage?: StageConfig;
  skipGates?: boolean;
  env?: Record<string, string>;
  bindingKind?: DerivedBindingKind;
  grants?: ResolvedStageGrants;
  attemptHome?: string;
  browserEnv?: Record<string, string>;
  model?: string;
  routeFunction?: { id: string; grants: import("../config/loadFunction.js").FunctionGrant[] };
  completion?: import("../types/completion.js").CompletionContract;
  /** Catalog pipeline id. The worker cannot choose the artifact owner. */
  pipelineId?: string;
  /** The run's stored owner. */
  owner: OwnerScope;
};

export type StageLaunchResult =
  | { type: "succeeded" }
  | { type: "failed"; reason: string; providerError?: ProviderErrorDetail }
  | { type: "waiting" };

export type ActiveStageProcess = {
  /** The run's owner. */
  owner: OwnerScope;
  runId: string;
  stageId: string;
  startedAt: number;
};

type TrackedChild = ActiveStageProcess & {
  child: ChildProcess;
  hostInitiatedKill: boolean;
};

export type StageProcessLauncherOptions = {
  /** The Host's limit on built-in stage tools, passed to each worker. */
  builtinTools?: readonly StageBuiltinToolName[];
  maxActiveStageProcesses?: number;
  env?: Record<string, string | undefined>;
  cliEntry?: string;
  logger?: Logger;
  /** Test seam: override child_process.fork. */
  forkFn?: typeof childProcess.fork;
  functionInvoker?: StageFunctionHost;
  /** Host-owned email bag; used when its cwd matches the stage factory cwd. */
  emailHost?: EmailHost;
  /** Test seam / override for creating email hosts when none is injected. */
  createEmailHost?: (cwd: string, owner: OwnerScope) => EmailHost;
  /** Host-owned artifact services. Created for this launcher when omitted. */
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  /** Host channel ledger for the project cwd. Other cwds get a host on this launcher. */
  /** The channel connections of a stage's owner. */
  channelHost?: (owner: OwnerScope) => ChannelHost | undefined;
};

function defaultStageCliEntry(): string {
  const source = import.meta.url.split("?")[0]?.endsWith(".ts") === true;
  return fileURLToPath(
    new URL(source ? "../cli.ts" : "../cli.js", import.meta.url),
  );
}

function isTypeScriptEntry(entry: string): boolean {
  return /\.(?:m|c)?ts$/.test(entry);
}

/**
 * A compiled `dist/cli.js` child is plain node. `npm run dev` is TypeScript,
 * and this launcher sets execArgv explicitly so the parent's tsx loader is
 * not inherited. Load that entry with the same tsx hooks the dev CLI uses.
 */
function tsxLoaderExecArgv(): string[] {
  try {
    const preflight = fileURLToPath(import.meta.resolve("tsx/preflight"));
    const loader = import.meta.resolve("tsx");
    return ["--require", preflight, "--import", loader];
  } catch {
    return [];
  }
}

function flushCappedPartial(
  log: Logger,
  event: "stage.stdout" | "stage.stderr",
  text: string,
  maxLineBytes: number,
): string {
  let remaining = redactString(text, { namedSecrets: getNamedSecrets() });
  while (Buffer.byteLength(remaining, "utf8") > maxLineBytes) {
    const bytes = Buffer.from(remaining, "utf8");
    const originalBytes = bytes.byteLength;
    const piece = bytes.subarray(0, maxLineBytes).toString("utf8");
    log.info(event, piece, {
      truncated: true,
      original_bytes: originalBytes,
    });
    remaining = bytes.subarray(maxLineBytes).toString("utf8");
  }
  return remaining;
}

function attachStreamLineLogger(
  stream: Readable | null,
  log: Logger,
  event: "stage.stdout" | "stage.stderr",
  maxLineBytes: number,
): void {
  if (!stream) return;
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      log.info(event, line);
    }
    buffer = flushCappedPartial(log, event, buffer, maxLineBytes);
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      buffer = flushCappedPartial(log, event, buffer, maxLineBytes);
      if (buffer.length > 0) {
        log.info(event, buffer);
      }
      buffer = "";
    }
  });
}

function activeKey(runId: string, stageId: string): string {
  return `${runId}\0${stageId}`;
}

function isStageWorkerResult(value: unknown): value is StageWorkerResult {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: string }).type;
  return type === "succeeded" || type === "failed" || type === "waiting";
}

function resultFromExitCode(
  code: number | null,
  signal: NodeJS.Signals | null,
  hostInitiatedKill: boolean,
): StageLaunchResult {
  if (code === STAGE_WORKER_EXIT.SUCCEEDED) {
    return { type: "succeeded" };
  }
  if (code === STAGE_WORKER_EXIT.WAITING) {
    return { type: "waiting" };
  }
  if (code === STAGE_WORKER_EXIT.FAILED) {
    return { type: "failed", reason: "stage failed" };
  }
  if (signal === "SIGKILL" && !hostInitiatedKill) {
    return { type: "failed", reason: "worker_oom_killed" };
  }
  return {
    type: "failed",
    reason:
      code === null
        ? signal
          ? `stage process exited (${signal})`
          : "stage process exited"
        : `stage process exit ${code}`,
  };
}

function resultFromWorkerMessage(msg: StageWorkerResult): StageLaunchResult {
  if (msg.type === "succeeded") {
    return { type: "succeeded" };
  }
  if (msg.type === "waiting") {
    return { type: "waiting" };
  }
  return {
    type: "failed",
    reason: msg.reason,
    ...(msg.providerError !== undefined ? { providerError: msg.providerError } : {}),
  };
}

const DEFAULT_KILL_AFTER_MS = 5000;

export function signalProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      process.kill(pid, signal);
      return;
    }
    process.kill(-pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") {
      throw error;
    }
  }
}

export type ProcessEntry = { pid: number; ppid: number; pgid: number };

export function parseProcStat(raw: string): ProcessEntry[] {
  const out: ProcessEntry[] = [];
  for (const record of raw.split(/\n(?=\d+ \()/)) {
    const match = /^(\d+) \(/.exec(record);
    const close = record.lastIndexOf(")");
    if (!match || close < match[0].length) continue;
    const rest = record.slice(close + 1).trim().split(/\s+/);
    const pid = Number(match[1]);
    const ppid = Number(rest[1]);
    const pgid = Number(rest[2]);
    if (
      /^[A-Za-z]$/.test(rest[0] ?? "") &&
      Number.isInteger(ppid) &&
      Number.isInteger(pgid)
    ) {
      out.push({ pid, ppid, pgid });
    }
  }
  return out;
}

function parsePsOutput(raw: string): ProcessEntry[] {
  const out: ProcessEntry[] = [];
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) {
      out.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]) });
    }
  }
  return out;
}

function readProcessTable(): ProcessEntry[] {
  const options = {
    encoding: "utf8" as const,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 2000,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
  };
  if (process.platform === "linux") {
    try {
      return parseProcStat(
        childProcess.execFileSync(
          "sh",
          ["-c", "cat /proc/[0-9]*/stat 2>/dev/null; exit 0"],
          options,
        ),
      );
    } catch {
      return [];
    }
  }
  try {
    return parsePsOutput(
      childProcess.execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], options),
    );
  } catch {
    return [];
  }
}

export function snapshotDescendants(rootPid: number | undefined): Map<number, ProcessEntry> {
  const found = new Map<number, ProcessEntry>();
  if (rootPid === undefined || process.platform === "win32") return found;
  const table = readProcessTable();
  const byParent = new Map<number, ProcessEntry[]>();
  for (const entry of table) {
    const list = byParent.get(entry.ppid) ?? [];
    list.push(entry);
    byParent.set(entry.ppid, list);
  }
  const stack = [rootPid];
  while (stack.length > 0 && found.size < 4096) {
    for (const entry of byParent.get(stack.pop()!) ?? []) {
      if (found.has(entry.pid) || entry.pid === process.pid || entry.pid === rootPid) continue;
      found.set(entry.pid, entry);
      stack.push(entry.pid);
    }
  }
  return found;
}

export function signalDescendants(
  tracked: ReadonlyMap<number, ProcessEntry>,
  signal: NodeJS.Signals,
): void {
  if (process.platform === "win32" || tracked.size === 0) return;
  const live = new Map(readProcessTable().map((entry) => [entry.pid, entry]));
  const hostPgid = live.get(process.pid)?.pgid;
  for (const [pid, recorded] of tracked) {
    if (pid === process.pid || pid <= 1) continue;
    const current = live.get(pid);
    if (!current || current.pgid !== recorded.pgid) continue;
    if (
      current.ppid !== recorded.ppid &&
      current.ppid !== 1 &&
      live.has(recorded.ppid)
    ) {
      continue;
    }
    if (recorded.pgid === pid && pid !== hostPgid) signalProcessGroup(pid, signal);
    try {
      process.kill(pid, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  }
}

export class StageProcessLauncher {
  private readonly maxActive: number;
  private readonly env: Record<string, string | undefined>;
  private readonly explicitChildExtras: Record<string, string> | undefined;
  private readonly cliEntry: string;
  private readonly workerExecArgv: string[];
  private readonly logger: Logger;
  private readonly forkFn: typeof childProcess.fork;
  private readonly active = new Map<string, TrackedChild>();
  private readonly capacity: Semaphore.Semaphore | undefined;
  private readonly waiters = new Map<string, Set<Fiber.Fiber<number>>>();
  private readonly cancelledRuns = new Set<string>();
  /** Launches that have no child yet. `cancelledRuns` is cleared when `cancelRun` returns, so each keeps its own mark. */
  private readonly starting = new Set<{ runId: string; stageId: string; hasSlot: boolean; cancelled: boolean }>();
  private readonly heapMb: number;
  private readonly functionInvokerOption: StageFunctionHost | undefined;
  private resolvedFunctionInvoker: StageFunctionHost | undefined;
  private fallbackFunctionInvoker: FunctionInvoker | undefined;
  private readonly functionCalls = new Map<ChildProcess, Set<string>>();
  private readonly mcpCalls = new Map<ChildProcess, Map<string, AbortController>>();
  private artifactStore: RunStore | undefined;
  private artifactServices: ArtifactHostServices | undefined;
  private readonly injectedEmailHost: EmailHost | undefined;
  private readonly createEmailHostFn: (cwd: string, owner: OwnerScope) => EmailHost;
  private readonly emailHosts = new Map<string, EmailHost>();
  private readonly memoryStore: MemoryStorePort | undefined;
  private readonly builtinTools: readonly StageBuiltinToolName[] | undefined;
  private readonly channelHostSource: ((owner: OwnerScope) => ChannelHost | undefined) | undefined;
  private readonly channelHosts = new Map<string, ChannelHost>();

  private artifactHostStore(): RunStore {
    if (!this.artifactStore) {
      this.artifactStore = createRunStore({ rootDir: globalStageflowHome() });
    }
    return this.artifactStore;
  }

  /** Accounts belong to the Host's email owner; a launcher with no Host email host uses the run's. */
  private emailHostForCwd(cwd: string, owner: OwnerScope): EmailHost {
    const emailOwner = this.injectedEmailHost?.accounts?.owner ?? owner;
    const key = path.resolve(cwd);
    if (
      this.injectedEmailHost !== undefined &&
      path.resolve(this.injectedEmailHost.cwd) === key
    ) {
      return this.injectedEmailHost;
    }
    const cached = `${emailOwner.id}\0${key}`;
    let host = this.emailHosts.get(cached);
    if (!host) {
      host = this.createEmailHostFn(key, emailOwner);
      this.emailHosts.set(cached, host);
    }
    return host;
  }

  constructor(options: StageProcessLauncherOptions = {}) {
    this.env = options.env ?? process.env;
    this.builtinTools = options.builtinTools;
    this.explicitChildExtras =
      options.env !== undefined && options.env !== process.env
        ? Object.fromEntries(
            Object.entries(options.env).filter(
              (entry): entry is [string, string] =>
                entry[1] !== undefined &&
                !isForeverDeniedSecret(entry[0]) &&
                !isAmbientBlockedEnv(entry[0]),
            ),
          )
        : undefined;
    this.maxActive = readMaxActiveStageProcesses(
      this.env,
      options.maxActiveStageProcesses,
    );
    this.capacity = Number.isFinite(this.maxActive)
      ? Semaphore.makeUnsafe(this.maxActive)
      : undefined;
    this.heapMb = getContainerLimits().maxOldSpaceSizeMb;
    this.cliEntry = options.cliEntry ?? defaultStageCliEntry();
    this.workerExecArgv = [
      `--max-old-space-size=${this.heapMb}`,
      ...(isTypeScriptEntry(this.cliEntry) ? tsxLoaderExecArgv() : []),
    ];
    this.logger =
      options.logger ?? rootLogger.child({ component: "runtime" });
    this.forkFn = options.forkFn ?? childProcess.fork;
    this.functionInvokerOption = options.functionInvoker;
    this.injectedEmailHost = options.emailHost;
    this.createEmailHostFn = options.createEmailHost ?? createEmailHost;
    this.artifactServices = options.artifacts;
    this.memoryStore = options.memories;
    this.channelHostSource = options.channelHost;
  }

  private channelHostForCwd(cwd: string, owner: OwnerScope): ChannelHost {
    const root = path.resolve(cwd);
    const shared = this.channelHostSource?.(owner);
    // An owner-wide host (an owner other than the Host owner) serves every project of its owner.
    if (shared && shared.owner.id === owner.id && (shared.ownerWide || path.resolve(shared.cwd) === root)) return shared;
    const key = `${owner.id}\0${root}`;
    let host = this.channelHosts.get(key);
    if (!host) {
      host = createChannelHost(root, { owner });
      this.channelHosts.set(key, host);
    }
    return host;
  }

  /** Re-reads connections.yaml in every private host this launcher created. */
  async reloadChannelHosts(): Promise<void> {
    // A configuration that no longer loads keeps the old registry.
    await Promise.all([...this.channelHosts.values()].map(host => host.reload().catch(() => undefined)));
  }

  /** Stops every private host this launcher created. */
  async stopChannelHosts(): Promise<void> {
    const hosts = [...this.channelHosts.values()];
    this.channelHosts.clear();
    await Promise.all(hosts.map(host => host.stop().catch(() => undefined)));
  }

  private artifactHostServices(): ArtifactHostServices {
    this.artifactServices ??= createArtifactHostServices({ functions: this.ownFunctionInvoker() });
    return this.artifactServices;
  }

  private functionHost(): StageFunctionHost {
    this.resolvedFunctionInvoker ??= this.functionInvokerOption ?? this.ownFunctionInvoker();
    return this.resolvedFunctionInvoker;
  }

  /** The injected invoker when it is a full one, else one over this launcher's store. */
  private ownFunctionInvoker(): FunctionInvoker {
    if (this.functionInvokerOption instanceof FunctionInvoker) return this.functionInvokerOption;
    this.fallbackFunctionInvoker ??= createFunctionInvoker({
      store: this.artifactHostStore().functions,
      stageflowHome: globalStageflowHome(),
    });
    return this.fallbackFunctionInvoker;
  }

  private async cancelFunctionInvocations(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const host = this.functionHost();
    await Promise.all(ids.map((id) => host.cancel(id).catch(() => undefined)));
  }

  activeCount(): number {
    return this.active.size;
  }

  getActiveStageProcesses(): ActiveStageProcess[] {
    return [...this.active.values()].map(({ owner, runId, stageId, startedAt }) => ({
      owner,
      runId,
      stageId,
      startedAt,
    }));
  }

  signalAllActive(signal: NodeJS.Signals): void {
    for (const entry of this.active.values()) {
      entry.hostInitiatedKill = true;
      signalProcessGroup(entry.child.pid, signal);
    }
  }

  launch(input: StageLaunchInput): Promise<StageLaunchResult> {
    return runEffect(this.launchEffect(input));
  }

  launchEffect(input: StageLaunchInput): Effect.Effect<StageLaunchResult> {
    return Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => this.acquireLaunch(input),
        catch: (cause) => cause,
      }).pipe(Effect.orDie),
      (acquired) =>
        acquired.tracked === undefined
          ? Effect.promise(() => acquired.result)
          : Effect.tryPromise({
              try: () => acquired.result,
              catch: (cause) => cause,
            }).pipe(Effect.orDie),
      (acquired, exit) =>
        acquired.tracked !== undefined &&
        !Exit.isSuccess(exit) &&
        acquired.tracked.child.exitCode == null &&
        acquired.tracked.child.signalCode == null
          ? this.terminateChild(acquired.tracked, DEFAULT_KILL_AFTER_MS)
          : Effect.void,
    );
  }

  private async acquireLaunch(
    input: StageLaunchInput,
  ): Promise<{ tracked?: TrackedChild; result: Promise<StageLaunchResult> }> {
    input = { ...input, stage: input.stage ? structuredClone(input.stage) : undefined };
    const start = { runId: input.runId, stageId: input.stageId, hasSlot: false, cancelled: false };
    this.starting.add(start);
    let slotOwnedBySpawn = false;
    try {
      start.hasSlot = await this.waitForCapacity(input.runId);
      if (!start.hasSlot || start.cancelled || this.cancelledRuns.has(input.runId)) {
        return { result: Promise.resolve({ type: "failed", reason: "cancelled" }) };
      }
      // Read after `start` is registered, so a cancel that arrives meanwhile is seen.
      const refused = await this.openHostResources(input);
      if (refused !== undefined) return { result: Promise.resolve({ type: "failed", reason: refused }) };
      // Read once a slot is free, so a key changed while this stage waited is used.
      const cursorApiKey = isCursorModelRef(input.model ?? "")
        ? // The Host environment's key is the Host owner's; another owner's worker gets only their own.
          await readCursorApiKey(isConfinedOwner(input.owner) ? {} : { ...process.env, ...this.env }, undefined, input.owner)
        : undefined;
      if (start.cancelled) {
        return { result: Promise.resolve({ type: "failed", reason: "cancelled" }) };
      }
      const spawned = this.spawnAndWait(input, cursorApiKey);
      slotOwnedBySpawn = true;
      return spawned;
    } finally {
      this.starting.delete(start);
      if (start.hasSlot && !slotOwnedBySpawn) {
        this.releaseCapacity();
      }
    }
  }

  /**
   * Reads the email accounts and connections the stage's worker needs, for a stage that names none too: its
   * environment drops the variables they name. Answers the code a stage that cannot use them fails with.
   */
  private async openHostResources(input: StageLaunchInput): Promise<string | undefined> {
    const cwd = input.factoryCwd ?? input.operatorCatalog?.cwd ?? input.rootDir;
    // The Host's email accounts are its owner's alone.
    if (input.stage?.email?.length && runWithOwner(input.owner, isConfinedOwner)) return "EMAIL_UNAUTHORIZED";
    try {
      const accounts = this.emailHostForCwd(cwd, input.owner).accounts;
      if (input.stage?.email?.length) validateStageEmailAccounts(await accounts.open(), input.stage);
      else await accounts.open();
      const channelHost = this.channelHostForCwd(cwd, input.owner);
      // With connections off no stage has channels. The file is read only for the variable names the worker must not
      // get, so one that does not load fails no stage.
      if (isCapabilityDisabledByHost("channel_connections")) await channelHost.open().catch(() => undefined);
      else if (input.stage?.channels?.length) validateStageChannelConnections(await channelHost.open(), input.stage);
      else await channelHost.open();
    } catch (error) {
      if (error instanceof EmailError || error instanceof ChannelError) return error.code;
      throw error;
    }
    return undefined;
  }

  async cancelStage(
    runId: string,
    stageId: string,
    killAfterMs = 5000,
  ): Promise<void> {
    for (const start of this.starting) {
      if (start.hasSlot && start.runId === runId && start.stageId === stageId) start.cancelled = true;
    }
    const children = [...this.active.values()].filter(
      (entry) => entry.runId === runId && entry.stageId === stageId,
    );
    await this.terminateChildren(children, killAfterMs);
  }

  async cancelRun(runId: string, killAfterMs = 5000): Promise<void> {
    this.cancelledRuns.add(runId);
    for (const start of this.starting) if (start.runId === runId) start.cancelled = true;
    const waiting = this.waiters.get(runId);
    if (waiting !== undefined) {
      this.waiters.delete(runId);
      await runEffect(Fiber.interruptAll(waiting));
    }

    const children = [...this.active.values()].filter(
      (entry) => entry.runId === runId,
    );
    if (children.length === 0) {
      this.cancelledRuns.delete(runId);
      return;
    }

    await this.terminateChildren(children, killAfterMs);
    this.cancelledRuns.delete(runId);
  }

  private async terminateChildren(
    children: TrackedChild[],
    killAfterMs: number,
  ): Promise<void> {
    if (children.length === 0) return;

    for (const entry of children) {
      entry.hostInitiatedKill = true;
    }

    await runEffect(
      Effect.all(
        children.map((entry) => this.terminateChild(entry, killAfterMs)),
        { concurrency: children.length },
      ),
    );
  }

  private terminateChild(
    entry: TrackedChild,
    killAfterMs: number,
  ): Effect.Effect<void> {
    entry.hostInitiatedKill = true;
    return Effect.callback<void>((resume) => {
      const child = entry.child;
      const pid = child.pid;
      let settled = false;
      let exited = false;
      let escalateTimer: NodeJS.Timeout | undefined;
      const tracked = snapshotDescendants(pid);
      const finish = () => {
        if (settled) return;
        settled = true;
        if (escalateTimer !== undefined) clearTimeout(escalateTimer);
        resume(Effect.void);
      };
      child.once("exit", () => {
        exited = true;
        signalProcessGroup(pid, "SIGKILL");
        signalDescendants(tracked, "SIGKILL");
        finish();
      });
      signalProcessGroup(pid, "SIGTERM");
      signalDescendants(tracked, "SIGTERM");
      if (killAfterMs > 0) {
        escalateTimer = setTimeout(() => {
          if (!exited) {
            for (const [dpid, dentry] of snapshotDescendants(pid)) tracked.set(dpid, dentry);
            signalProcessGroup(pid, "SIGKILL");
            signalDescendants(tracked, "SIGKILL");
          }
        }, killAfterMs);
      }
    });
  }

  private async waitForCapacity(runId: string): Promise<boolean> {
    if (this.cancelledRuns.has(runId)) {
      return false;
    }
    const capacity = this.capacity;
    if (capacity === undefined) {
      return true;
    }
    if (Effect.runSync(capacity.takeIfAvailable(1))) {
      return true;
    }
    const fiber = Effect.runFork(capacity.take(1));
    let waiting = this.waiters.get(runId);
    if (waiting === undefined) {
      waiting = new Set();
      this.waiters.set(runId, waiting);
    }
    waiting.add(fiber);
    let exit;
    try {
      exit = await Effect.runPromise(Fiber.await(fiber));
    } finally {
      waiting.delete(fiber);
      if (waiting.size === 0 && this.waiters.get(runId) === waiting) {
        this.waiters.delete(runId);
      }
    }
    if (!Exit.isSuccess(exit)) {
      return false;
    }
    if (this.cancelledRuns.has(runId)) {
      this.releaseCapacity();
      return false;
    }
    return true;
  }

  private releaseCapacity(): void {
    if (this.capacity === undefined) {
      return;
    }
    Effect.runSync(this.capacity.release(1));
  }

  private spawnAndWait(
    input: StageLaunchInput,
    cursorApiKey: string | undefined,
  ): { tracked?: TrackedChild; result: Promise<StageLaunchResult> } {
    const factoryCwd = input.factoryCwd ?? input.operatorCatalog?.cwd ?? input.rootDir;
    const mode =
      input.mode ?? (input.resumeAnswer !== undefined ? "resume" : "run");
    const args = [
      "internal",
      "run-stage",
      "--run-id",
      input.runId,
      "--stage-id",
      input.stageId,
      "--owner",
      input.owner.id,
      "--mode",
      mode,
    ];
    if (input.resumeAnswer !== undefined) {
      args.push("--resume-answer-stdin");
    }
    if (input.attempt !== undefined) {
      args.push("--attempt", String(input.attempt));
    }
    if (input.sessionFilePath !== undefined) {
      args.push("--session-file", input.sessionFilePath);
    }
    if (input.operatorCatalog?.cwd !== undefined) {
      args.push("--operator-cwd", input.operatorCatalog.cwd);
    }
    if (input.operatorCatalog?.agentDir !== undefined) {
      args.push("--operator-agent-dir", input.operatorCatalog.agentDir);
    }
    if (input.skipGates) {
      args.push("--skip-gates");
    }
    if (this.builtinTools !== undefined) {
      args.push("--builtin-tools", this.builtinTools.join(","));
    }

    if (this.cancelledRuns.has(input.runId)) {
      this.releaseCapacity();
      return { result: Promise.resolve({ type: "failed", reason: "cancelled" }) };
    }

    const hostEnv: NodeJS.ProcessEnv = { ...process.env, ...this.env };
    const built = buildStageEnvironment({
      hostEnv,
      owner: input.owner,
      cacheVars: ensureStageCacheDirs(),
      grants: input.grants,
      attemptHome: input.attemptHome,
      runVars: input.browserEnv,
      packageVersion: PACKAGE_VERSION,
    });
    for (const warning of built.warnings) {
      this.logger.warn("stage.env.passthrough", warning, {
        run_id: input.runId,
        stage_id: input.stageId,
      });
    }
    const withExtras =
      this.explicitChildExtras !== undefined && !isConfinedOwner(input.owner)
        ? { ...built.env, ...this.explicitChildExtras }
        : built.env;
    const overlaid = overlayStageBindingEnv(
      withExtras,
      input.env ?? {},
      input.bindingKind ?? "unbound",
    );
    const withBrowser =
      input.browserEnv !== undefined
        ? {
            ...Object.fromEntries(
              Object.entries(overlaid).filter(
                ([name]) => !name.startsWith(BROWSER_ENV_PREFIX),
              ),
            ),
            ...input.browserEnv,
          }
        : overlaid;
    const childEnv: Record<string, string> = {
      ...withBrowser,
      [PI_HOME_AUTH_PATH_ENV]: sfOwnedAuthPath(),
      SF_WORKER_STAGEFLOW_HOME: globalStageflowHome(),
    };
    // The worker holds another owner to the same limits as the Host does.
    delete childEnv[SF_WORKER_HOST_OWNER];
    const hostOwnerId = servingHostOwnerId();
    if (hostOwnerId !== undefined) childEnv[SF_WORKER_HOST_OWNER] = hostOwnerId;
    if (
      cursorApiKey !== undefined &&
      cursorApiKey !== "" &&
      childEnv.CURSOR_API_KEY === undefined
    ) {
      childEnv.CURSOR_API_KEY = cursorApiKey;
    }

    const child = this.forkFn(this.cliEntry, args, {
      cwd: input.rootDir,
      env: channelsWorkerEnvironment(emailWorkerEnvironment({ ...childEnv, [SF_STAGE_WORKER]: "1" }, this.emailHostForCwd(factoryCwd, input.owner).accounts), this.channelHostForCwd(factoryCwd, input.owner)),
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      detached: true,
      // Explicit: do not inherit Host execArgv; set heap from cgroup budget.
      // TypeScript entries also get the tsx loader, since that inheritance is off.
      execArgv: this.workerExecArgv,
    });
    if (input.resumeAnswer !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(input.resumeAnswer));
    }

    const key = activeKey(input.runId, input.stageId);
    const tracked: TrackedChild = {
      child,
      owner: input.owner,
      runId: input.runId,
      stageId: input.stageId,
      startedAt: Date.now(),
      hostInitiatedKill: false,
    };
    this.active.set(key, tracked);

    const stageLog = this.logger.child({
      run_id: input.runId,
      stage_id: input.stageId,
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
    });
    const maxLineBytes = resolveLogMaxLineBytes(this.env);
    attachStreamLineLogger(child.stdout, stageLog, "stage.stdout", maxLineBytes);
    attachStreamLineLogger(child.stderr, stageLog, "stage.stderr", maxLineBytes);

    // The child freezes host-login names in its own process. Classify from the
    // stage this parent forked; do not read that map.
    const frozenPromise = classifyParentHostLogin({
      stage: input.stage,
      bindingKind: input.bindingKind,
      factoryCwd,
      rootDir: input.rootDir,
      env: input.env,
    });

    const result = new Promise<StageLaunchResult>((resolve) => {
      let settled = false;

      const cleanup = () => {
        this.active.delete(key);
        this.releaseCapacity();
      };

      const finish = (result: StageLaunchResult) => {
        if (settled) return;
        settled = true;
        const pending = [...(this.functionCalls.get(child) ?? [])];
        this.functionCalls.delete(child);
        for (const controller of this.mcpCalls.get(child)?.values() ?? []) controller.abort();
        this.mcpCalls.delete(child);
        void this.cancelFunctionInvocations(pending).finally(() => {
          cleanup();
          resolve(result);
        });
      };

      child.on("message", (message: unknown) => {
        const request = message as { type?: string; requestId?: unknown; input?: unknown };
        if (!settled && isStageFunctionMessage(message)) {
          if (request.type === "function.invoke" && typeof request.requestId === "string") {
            let ids = this.functionCalls.get(child);
            if (!ids) {
              ids = new Set();
              this.functionCalls.set(child, ids);
            }
            ids.add(request.requestId);
          }
          void runWithOwner(input.owner, () => handleStageFunctionMessage(
            request,
            this.functionHost(),
            input.factoryCwd ?? input.rootDir,
            (payload) => {
              if (child.connected && !settled) child.send(payload);
            },
            () => child.connected === true && !settled,
            {
              grantsFor(functionId, kind, options) {
                return resolveStageFunctionGrants({
                  stage: input.stage,
                  completion: input.completion,
                  routeFunction: input.routeFunction,
                  lookup: {
                    functionId,
                    kind,
                    attachmentId: options?.attachmentId,
                    phase: options?.phase,
                  },
                });
              },
            },
          )).finally(() => {
            if (request.type === "function.invoke" && typeof request.requestId === "string") {
              this.functionCalls.get(child)?.delete(request.requestId);
            }
          });
          return;
        }
        if (!settled && ["email.send", "email.reply", "email.search", "email.getMessage", "email.downloadAttachment"].includes(request?.type ?? "")) {
          void (async () => {
            if (typeof request.requestId !== "string" || request.requestId.length > 100) return;
            let response: object;
            try {
              const stage = input.stage;
              if (!stage || settled) throw new EmailError("EMAIL_UNAUTHORIZED");
              const email = stageEmail(this.emailHostForCwd(factoryCwd, input.owner).mailbox, stage, input.runId, input.workspaceDir ? { workspaceDir: input.workspaceDir, attempt: input.attempt ?? 1 } : undefined);
              if (request.type === "email.send") response = { receipt: await email.send(request.input as SendEmailInput) };
              else if (request.type === "email.reply") response = { receipt: await email.reply(request.input as ReplyToEmailInput) };
              else if (request.type === "email.search") response = { result: await email.search(request.input as SearchEmailsInput) };
              else if (request.type === "email.getMessage") response = { result: await email.getMessage(request.input as EmailMessageRef) };
              else response = { result: await email.downloadAttachment(request.input as DownloadEmailAttachmentInput) };
            } catch (error) {
              const fault = error instanceof EmailError ? error : new EmailError("EMAIL_UNAUTHORIZED");
              response = { error: { code: fault.code, retryable: fault.retryable, ...(fault.unsupportedFields ? { unsupportedFields: fault.unsupportedFields } : {}) } };
            }
            if (child.connected && !settled) child.send({ type: "email.response", requestId: request.requestId, ...response });
          })();
          return;
        }
        const memoryVerb = request?.type;
        if (!settled && isMemoryVerb(memoryVerb)) {
          void (async () => {
            if (typeof request.requestId !== "string" || request.requestId.length > 100) return;
            let response: object;
            try {
              const stage = input.stage;
              if (!stage || settled) throw new MemoryError("MEMORY_NOT_ATTACHED");
              response = await runMemoryRequest(memoryHostFor(process.env, () => input.owner, this.memoryStore), stage.memories ?? [], memoryVerb, request.input);
            } catch (error) {
              const code = error instanceof MemoryError ? error.code : "MEMORY_UNREADABLE";
              response = { error: { code } };
            }
            if (child.connected && !settled) child.send({ type: "memory.response", requestId: request.requestId, ...response });
          })();
          return;
        }
        if (!settled && isStageMcpMessage(message)) {
          if (typeof request.requestId !== "string" || request.requestId.length === 0 || request.requestId.length > 100) return;
          const requestId = request.requestId;
          if (request.type === "mcp.cancel") {
            this.mcpCalls.get(child)?.get(requestId)?.abort();
            return;
          }
          const controller = new AbortController();
          let calls = this.mcpCalls.get(child);
          if (!calls) {
            calls = new Map();
            this.mcpCalls.set(child, calls);
          }
          calls.set(requestId, controller);
          void runWithOwner(input.owner, async () => {
            let result: object;
            try {
              const frozen = await frozenPromise;
              if (controller.signal.aborted || settled) return;
              if (request.type === "mcp.list") {
                result = await serveStageMcpList({
                  frozen,
                  stage: input.stage ?? {},
                  signal: controller.signal,
                });
              } else {
                const body = stageMcpCallBody(request.input);
                result = body
                  ? await serveStageMcpCall({
                      frozen,
                      stage: input.stage ?? {},
                      server: body.server,
                      tool: body.tool,
                      arguments: body.arguments,
                      signal: controller.signal,
                    })
                  : { ok: false, code: "permission_denied", message: "permission_denied" };
              }
            } catch {
              result = controller.signal.aborted
                ? { ok: false, code: "cancelled", message: "cancelled" }
                : { ok: false, code: "connect_failed", message: "connect_failed" };
            }
            if (child.connected && !settled) child.send({ type: "mcp.response", requestId, result });
          }).finally(() => {
            this.mcpCalls.get(child)?.delete(requestId);
          });
          return;
        }
        if (!settled && isArtifactWorkerMessage(message)) {
          void (async () => {
            if (typeof request.requestId !== "string" || request.requestId.length === 0 || request.requestId.length > 100) return;
            let response: object;
            try {
              const stage = input.stage;
              if (!stage || stage.artifacts?.publish !== true || settled) {
                throw new SessionPublishError("artifact.invalid_shape", "publish is not enabled");
              }
              if (!input.pipelineId) {
                throw new SessionPublishError("artifact.invalid_shape", "pipeline id is not available");
              }
              const store = this.artifactHostStore();
              const artifacts = this.artifactHostServices();
              const artifactStore = hostArtifactStore(store, artifacts);
              if (!artifactStore) throw new SessionPublishError("artifact.invalid_shape", "artifact publish is not available");
              const stores = artifactPublishStores(store, artifactStore, artifacts);
              const context: SessionPublishContext = {
                owner: { kind: "stage", pipeline: input.pipelineId, stage: stage.id },
                ownerScope: input.owner,
                projectRoot: input.factoryCwd ?? input.rootDir,
                source: {
                  runId: input.runId,
                  stageId: input.stageId,
                  attempt: input.attempt ?? 1,
                },
              };
              if (request.type === "artifact.expect") {
                response = {
                  ids: await listPublishedIdsForAttempt(stores, input.owner, {
                    runId: input.runId,
                    stageId: input.stageId,
                    attempt: input.attempt ?? 1,
                  }),
                };
              } else {
                assertWorkerPublishInput(request.input);
                const wire = request.input as ArtifactWorkerPublishInput;
                const result = await publishSessionArtifact(
                  { stores, roots: await catalogRootsForArtifacts(store, input.owner), catalog: artifacts.catalog, programs: artifacts.programs },
                  context,
                  {
                    id: wire.id,
                    kind: wire.kind,
                    title: wire.title,
                    description: wire.description,
                    tags: wire.tags,
                    summary: wire.summary,
                    bytes: decodeWorkerPublishBytes(wire.content_base64),
                    ...(wire.manifest !== undefined ? { manifest: wire.manifest } : {}),
                    ...(typeof wire.source_path === "string" ? { sourcePath: wire.source_path } : {}),
                  },
                );
                response = { result };
              }
            } catch (error) {
              response = { error: artifactWorkerFault(error) };
            }
            if (child.connected && !settled) {
              child.send({ type: "artifact.response", requestId: request.requestId, ...response });
            }
          })();
          return;
        }
        if (!settled && request?.type === "channel.send") {
          void (async () => {
            if (typeof request.requestId !== "string" || request.requestId.length > 100) return;
            let response: object;
            try {
              const stage = input.stage;
              if (!stage || settled) throw new ChannelError("CHANNEL_UNAUTHORIZED");
              response = { receipt: await stageChannels(this.channelHostForCwd(factoryCwd, input.owner), stage, input.runId).send(request.input as ChannelSendInput) };
            } catch (error) {
              response = { error: channelFault(error) };
            }
            if (child.connected && !settled) child.send({ type: "channel.response", requestId: request.requestId, ...response });
          })();
          return;
        }
        if (!isStageWorkerResult(message)) return;
        finish(resultFromWorkerMessage(message));
      });

      child.on("exit", (code, signal) => {
        if (settled) return;
        finish(
          resultFromExitCode(code, signal, tracked.hostInitiatedKill),
        );
      });

      child.on("error", (err) => {
        finish({
          type: "failed",
          reason: err instanceof Error ? err.message : String(err),
        });
      });
    });
    return { tracked, result };
  }
}
