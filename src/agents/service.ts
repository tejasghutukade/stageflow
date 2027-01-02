import { nameInUse } from "../config/nameInUse.js";
import { escapesConfinedRoot } from "./projectRoot.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { grantedStageflowTools } from "../toolkit/meta.js";
import { callerMay } from "../owner/access.js";
import { agentHoldsManageTools, approvalNeedsManage } from "./manageTools.js";
import { isUsernameEntry, normalizeSender, openToAnyone, senderAllowed } from "./communications/allowlist.js";
import { openChannelIssues } from "./communications/openChannel.js";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  BUILTIN_TOOL_IDS,
  grantedBuiltinTools,
  parseAgentDefinition,
  parseAgentYaml,
  serializeAgentDefinition,
  stageflowDefinitionValidation,
  stageflowStaleIssues,
  type AgentDefinition,
  type AgentIssue,
} from "../config/loadAgent.js";
import { attachmentIssuesFromFiles, readFunctionFile } from "../config/loadFunction.js";
import { agentThreadKey, inboundDedupeKey, sessionThreadKey, type AgentInboundMessage } from "./communications/port.js";
import {
  MemoryInboundEventStore,
  type InboundClaim,
  type InboundEventStore,
} from "../inbound/inboundEventStore.js";
import { getRequestOwner } from "../owner/context.js";
import { OwnerScopeError, type OwnerScope } from "../owner/ownerScope.js";
import { LATEST_CHANNEL, type RevisionStore } from "../catalog/revisionStore.js";
import { generateAgentId } from "./agentId.js";
import { newWebChatSlug } from "./webChat/slug.js";
import { ApprovalBroker } from "./approvalBroker.js";
import type { AgentStorePort } from "./storePort.js";
import { deliveryLedger, scheduleLedger, type DeliveryLedger, type ScheduleLedger } from "./ledgers.js";
import { TurnLifecycle, type FinishInput } from "./turnLifecycle.js";
import type { UiPart } from "../artifacts/uiPart.js";
import { AgentError } from "./errors.js";
import { CapabilityDisabledError, isCapabilityDisabledByHost } from "../server/hostCapabilities.js";
import { applyEvalOverrides, EVAL_SESSION_SOURCE, isEvalSession, type EvalSessionOverrides } from "./evalSession.js";
import { consumerChannelIssues, publicChatVisitorNote, publicToolsIdentityIssues } from "./consumerSafety.js";
import { agentMemoryIssues } from "../memory/agentIssues.js";
import type { MemoryStorePort } from "../memory/store.js";
import { diffLines, type DiffLine } from "./lineDiff.js";
import { exportTurnsToOtlp } from "./otlpExport.js";
import { canApprove, effectiveAskFirst, isToolGranted, requiresAskFirst } from "./policy.js";
import {
  agentProjectKey,
  type AgentApproval,
  type AgentDefinitionRow,
  type AgentEvalScore,
  type AgentMessage,
  type AgentRevision,
  type AgentRevisionMeta,
  type AgentSession,
  type AgentSessionListItem,
  type AgentDelivery,
  type AgentSpan,
  type AgentTurn,
  type ApprovalActor,
  type RevisionSource,
  type SessionQuery,
  type SessionStats,
  type SessionStatus,
} from "./store.js";

/** Lookups outside the agents directory, used only to produce non-blocking warnings. */
export type AgentEnvironment = {
  /** Server names in the project's `.mcp.json`, or undefined when there is no usable catalog. */
  mcpServerNames(projectRoot: string): Promise<string[] | undefined>;
  skillNames(projectRoot: string): Promise<string[] | undefined>;
  connectionIds(): Promise<string[] | undefined>;
  /** What a connection talks to (inbox, Photon project), so two connections on one inbox count as one channel. */
  connectionIdentity?(connectionId: string): Promise<string | undefined>;
  /** What the model catalog says about an id, or undefined when it cannot be checked. */
  modelInfo?(id: string): Promise<{ known: boolean; nativeTools: boolean } | undefined>;
};

export type ConsumerPublicationGuard = {
  identityEnabled: boolean;
  hasChannelConnection(agentId: string, channelConnectionId: string): Promise<boolean>;
};

const NO_ENVIRONMENT: AgentEnvironment = {
  mcpServerNames: async () => undefined,
  skillNames: async () => undefined,
  connectionIds: async () => undefined,
};

export type AgentSummary = {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  revision: number;
  /** Problems with the file on disk; a non-empty list on a revision-0 agent means it never loaded. */
  issues: AgentIssue[];
  model: AgentDefinition["model"] | null;
  tools: { builtin: string[]; builtinTools: string[]; mcpServers: string[]; skills: string[]; browser: boolean };
  askFirst: string[];
  /** Connection the agent answers on, if any. */
  channelConnection: string | null;
  /** Cron expression when the agent starts sessions on a schedule. */
  scheduleCron: string | null;
  subAgents: string[];
  capture: AgentDefinition["observability"]["capture"] | null;
  /** Path of the public chat page (`/chat/<slug>`) while web chat is switched on and has a link. */
  webChatUrl: string | null;
  /** What anonymous visitors can do on the public link, or null when web chat is off or visitors already have tools. */
  webChatNote: string | null;
  stats: SessionStats;
  pendingApprovals: number;
  updatedAt: string;
};

/** Tools that return session transcripts, which hold visitors' messages. */
const CONVERSATION_READING_TOOLS = new Set(["get_agent_session"]);

export type AgentDetail = {
  agent: AgentSummary;
  definition: AgentDefinition | null;
  yaml: string | null;
  warnings: AgentIssue[];
};

export type ValidationResult = {
  definition: AgentDefinition | null;
  issues: AgentIssue[];
  warnings: AgentIssue[];
  yaml: string | null;
};

export type AgentSessionDetail = {
  session: AgentSession;
  messages: AgentMessage[];
  turns: AgentTurn[];
  /** Every recorded span, ordered by turn then start time. Empty when capture is off. */
  spans: AgentSpan[];
  approvals: AgentApproval[];
  pendingApproval: AgentApproval | null;
  evalScores: AgentEvalScore[];
  /** Channel replies and how they went, one per turn that had to reach someone. */
  deliveries: AgentDelivery[];
};

export type ActiveTurn = {
  session: AgentSession;
  definition: AgentDefinition;
  turn: AgentTurn;
  history: AgentMessage[];
  userMessage: AgentMessage;
};

export type ChangeActor = { source: RevisionSource; author?: string | null };

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Never says which owner or agent holds the link. */
const SLUG_TAKEN: AgentIssue = {
  path: "web_chat.slug",
  code: "web_chat.slug_taken",
  message: "This web chat link is already taken. Leave web_chat.slug out, or set it to \"\", to get a new link.",
};

const SLUG_NOT_GENERATED: AgentIssue = {
  path: "web_chat.slug",
  code: "web_chat.slug_not_generated",
  message: "This Host mints web chat links itself. Leave web_chat.slug out to keep the current link, or set it to \"\" for a new one.",
};

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function sameDefinition(left: AgentDefinition, right: AgentDefinition): boolean {
  return serializeAgentDefinition(left) === serializeAgentDefinition(right);
}

/** How many of the previous session's last messages a rolled channel session starts with, as context. */
const ROLLOVER_CARRIED_MESSAGES = 6;

/** A channel thread's cost cap counts spend across rollovers inside this window. */
const THREAD_COST_WINDOW_MS = 24 * 60 * 60_000;

export type SessionFunctionPins = {
  pinSession(projectRoot: string, sessionId: string, functionIds: readonly string[]): Promise<unknown>;
};

/** Where an agent's definition lives: its YAML file, or the store's current revision. */
export type AgentDefinitionSource = "files" | "store";

/**
 * With a capability off an agent cannot be given what it covers (the browser, a channel, web chat); one that
 * already has it can still be edited.
 */
function refuseSwitchedOffGrants(next: AgentDefinition, previous?: AgentDefinition): void {
  const grants = [
    ["browser_sessions", (d: AgentDefinition) => Boolean(d.tools.browser)],
    ["channel_connections", (d: AgentDefinition) => d.channel !== undefined],
    ["public_inbound", (d: AgentDefinition) => d.web_chat.enabled],
  ] as const;
  for (const [capability, has] of grants) {
    if (has(next) && !(previous && has(previous)) && isCapabilityDisabledByHost(capability)) {
      throw new CapabilityDisabledError(capability);
    }
  }
}

export class AgentService {
  private readonly store: AgentStorePort;
  private readonly functions: SessionFunctionPins | undefined;
  private readonly channels: Pick<RevisionStore, "getChannel"> | undefined;
  private readonly purgeArtifacts: ((sessionIds: readonly string[]) => Promise<unknown>) | undefined;
  private readonly environment: AgentEnvironment;
  private readonly getConsumerPublication: (() => ConsumerPublicationGuard | undefined) | undefined;
  private readonly now: () => Date;
  private readonly tails = new Map<string, Promise<unknown>>();
  /** Overrides of open eval sessions. Memory only: eval sessions do not survive a Host restart. */
  private readonly evalOverrides = new Map<string, EvalSessionOverrides>();
  /** Wakes a turn paused at an ask-first tool when its approval is decided. */
  readonly approvalBroker = new ApprovalBroker();
  /** Owns every legal change of a turn, its session and its approval. */
  private readonly lifecycle: TurnLifecycle;
  /** Reply delivery bookkeeping, for ReplyDelivery. */
  readonly deliveries: DeliveryLedger;
  /** Next-run bookkeeping, for the scheduler. */
  readonly schedules: ScheduleLedger;
  private readonly inboundEvents: InboundEventStore;
  private readonly boundOwner: OwnerScope;
  private readonly ownsRoot: ((owner: OwnerScope, projectRoot: string) => Promise<boolean>) | undefined;
  private readonly generatedSlugsOnly: boolean;
  /** Where definitions live: `files` (each agent's YAML file is the truth) or `store` (the store's current revision is). */
  readonly definitionSource: AgentDefinitionSource;
  /** Links `prepareWebChat` just minted, so `writeRevision` can tell them from supplied ones. */
  private readonly mintedSlugs = new Set<string>();
  private readonly memories: MemoryStorePort | undefined;

  constructor(options: {
    store: AgentStorePort;
    environment?: AgentEnvironment;
    now?: () => Date;
    /** How long a file must be unchanged before its stamp is trusted (default 2 s). */
    treeTrustMs?: number;
    getConsumerPublication?: () => ConsumerPublicationGuard | undefined;
    inboundEvents?: InboundEventStore;
    /** Pins function revisions onto a session. Host wiring supplies this; the service holds no database handle. */
    functions?: SessionFunctionPins;
    /** Deletes artifact rows for sessions. Artifacts are another domain; Host wiring supplies the call. */
    purgeSessionArtifacts?: (sessionIds: readonly string[]) => Promise<unknown>;
    /** Published channels, for entry points that name `channel:`. Without it such an entry point fails to open sessions. */
    channels?: Pick<RevisionStore, "getChannel">;
    /** Owner of work that is not inside a request (startup recovery, schedule fires). */
    owner: OwnerScope;
    /**
     * Whether an owner may keep agent files in a project root (`OwnerRoots.owns`). Without it every root is open to
     * every owner, as on a Host with one owner. A refused root is `agent.not_found`: its files are
     * never read into, or written for, that owner.
     */
    ownsRoot?: (owner: OwnerScope, projectRoot: string) => Promise<boolean>;
    /**
     * Web chat links are minted by the Host only: a link an author or a file supplies that is not the agent's
     * current one is refused (`web_chat.slug_not_generated`). Links can still be rotated (`slug: ""`).
     */
    generatedSlugsOnly?: boolean;
    /**
     * `store`: the store's current revision is each agent's definition. Saves write no file, an archive deletes none,
     * and a file that is missing or edited changes nothing; a file for an agent the store has never had is imported
     * once. Default `files`: `agents/<id>.agent.yaml` is the truth, as a local Host has always had it.
     */
    definitionSource?: AgentDefinitionSource;
    /** Where the memories an agent attaches are looked up. Default: the folders under `$STAGEFLOW_HOME`. */
    memories?: MemoryStorePort;
  }) {
    this.memories = options.memories;
    this.ownsRoot = options.ownsRoot;
    this.generatedSlugsOnly = options.generatedSlugsOnly === true;
    this.definitionSource = options.definitionSource ?? "files";
    this.channels = options.channels;
    this.store = options.store;
    this.functions = options.functions;
    this.purgeArtifacts = options.purgeSessionArtifacts;
    this.inboundEvents = options.inboundEvents ?? new MemoryInboundEventStore();
    this.treeTrustMs = options.treeTrustMs ?? 2_000;
    this.environment = options.environment ?? NO_ENVIRONMENT;
    this.getConsumerPublication = options.getConsumerPublication;
    this.boundOwner = options.owner;
    this.now = options.now ?? (() => new Date());
    this.lifecycle = new TurnLifecycle(this.store, this.approvalBroker, () => this.iso(), () => this.owner());
    this.deliveries = deliveryLedger(this.store, () => this.iso(), () => this.owner());
    this.schedules = scheduleLedger(this.store, () => this.owner());
  }

  /** Counts definition writes this service made, so a cache of definitions (the public chat slug index) knows to reread. */
  private definitionChanges = 0;

  /** Changes each time this service writes an agent definition's state or revision, in any owner or project. */
  definitionChangeCount(): number {
    return this.definitionChanges;
  }

  /** The service clock, so waits and expiries agree with stored timestamps. */
  clockMs(): number {
    return this.now().getTime();
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private agentAwait<A>(run: () => Promise<A>): Promise<A> {
    return runEffect(
      Effect.tryPromise({
        try: run,
        catch: (cause): Error =>
          cause instanceof AgentError ? cause : cause instanceof Error ? cause : new Error(String(cause)),
      }),
    );
  }

  /** Serialize file-and-database work per project so a save and a sync never interleave. */
  private exclusive<T>(projectRoot: string, work: () => Promise<T>): Promise<T> {
    const key = path.resolve(projectRoot);
    const previous = this.tails.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    this.tails.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private get storeIsTruth(): boolean {
    return this.definitionSource === "store";
  }

  private dir(projectRoot: string): string {
    return path.join(projectRoot, "agents");
  }

  private file(projectRoot: string, agentId: string): string {
    return path.join(this.dir(projectRoot), `${agentId}.agent.yaml`);
  }

  /* ---------- file sync ---------- */

  /**
   * What the agents directory looked like at the last full sync, per project: names, sizes and modification times.
   * While it is unchanged (and old enough to trust), a sync is one readdir and one stat per file, with no reads or
   * hashing. Cleared by our own writes and archives.
   */
  private readonly syncedTree = new Map<string, string>();

  /** A file touched this recently may be edited again within the clock's resolution, so its stamp is not trusted yet. */
  private readonly treeTrustMs: number;

  private async treeStamp(projectRoot: string): Promise<{ stamp: string; trusted: boolean }> {
    let names: string[];
    try {
      names = await readdir(this.dir(projectRoot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { stamp: "", trusted: true };
    }
    const parts: string[] = [];
    let newest = 0;
    for (const name of names.sort()) {
      if (!name.endsWith(".agent.yaml")) continue;
      try {
        const info = await stat(path.join(this.dir(projectRoot), name));
        newest = Math.max(newest, info.mtimeMs, info.ctimeMs);
        parts.push(`${name}:${info.size}:${info.mtimeMs}:${info.ino}`);
      } catch {
        parts.push(`${name}:gone`);
      }
    }
    return { stamp: parts.join("|"), trusted: Date.now() - Math.floor(newest) >= this.treeTrustMs };
  }

  /**
   * Bring the database in line with `agents/*.agent.yaml`. Only files whose
   * content hash changed are parsed. An unchanged tree costs a readdir and a
   * stat per file, and writes nothing; a changed or freshly touched one is
   * read and hashed in full.
   */
  /** Each owner keeps its own definitions of a directory, so each owner's sync is trusted separately. */
  private treeKey(projectRoot: string): string {
    return `${this.owner().id}\0${path.resolve(projectRoot)}`;
  }

  /** A write to a directory's files: every owner that reads that directory syncs it again. */
  private forgetTree(projectRoot: string): void {
    const suffix = `\0${path.resolve(projectRoot)}`;
    for (const key of [...this.syncedTree.keys()]) if (key.endsWith(suffix)) this.syncedTree.delete(key);
  }

  /** Refuses a root whose files belong to another owner, before anything is read from or written to it. */
  private async guardRoot(projectRoot: string): Promise<void> {
    if (this.ownsRoot && !(await this.ownsRoot(this.owner(), projectRoot))) {
      // Another owner's root reads as empty-handed: nothing in it exists for this owner.
      throw new AgentError("agent.not_found", "This project root belongs to another owner");
    }
    this.guardPath(projectRoot, this.dir(projectRoot));
  }

  /** Refuses an agents folder or file that a link takes out of the root of an owner held to it. */
  private guardPath(projectRoot: string, target: string): void {
    if (escapesConfinedRoot(projectRoot, target)) {
      throw new AgentError("agent.not_found", "This agent file is outside the project root");
    }
  }

  private async sync(projectRoot: string): Promise<void> {
    await this.guardRoot(projectRoot);
    const key = this.treeKey(projectRoot);
    const before = await this.treeStamp(projectRoot);
    if (before.trusted && this.syncedTree.get(key) === before.stamp) return;
    this.syncedTree.delete(key);
    await this.fullSync(projectRoot);
    // The stamp from before the sync: an edit that landed meanwhile differs from it and is picked up next time.
    if (before.trusted) this.syncedTree.set(key, before.stamp);
  }

  private async fullSync(projectRoot: string): Promise<void> {
    const projectKey = agentProjectKey(projectRoot);
    let names: string[];
    try {
      names = await readdir(this.dir(projectRoot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      names = [];
    }
    const seen = new Set<string>();
    for (const name of names.sort()) {
      if (!name.endsWith(".agent.yaml") || escapesConfinedRoot(projectRoot, path.join(this.dir(projectRoot), name))) continue;
      const agentId = name.slice(0, -".agent.yaml".length);
      seen.add(agentId);
      const text = await readFile(path.join(this.dir(projectRoot), name), "utf8");
      const fileHash = sha256(text);
      const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
      // With the store as the truth, a file only brings in an agent the store has never had.
      if (this.storeIsTruth && row) continue;
      if (row && row.fileHash === fileHash && !row.archived) continue;
      await this.applyFile(projectKey, agentId, text, fileHash, row);
    }
    // With the store as the truth, a file that is gone (a fresh disk, a deleted export) archives nothing.
    if (this.storeIsTruth) return;
    for (const row of await this.store.listDefinitions(this.owner(), projectKey)) {
      if (!seen.has(row.agentId) && !row.archived) {
        this.definitionChanges += 1;
        await this.store.updateDefinitionState(this.owner(), projectKey, row.agentId, { archived: true, fileHash: null }, this.iso());
      }
    }
  }

  private async applyFile(
    projectKey: string,
    agentId: string,
    text: string,
    fileHash: string,
    row: AgentDefinitionRow | undefined,
  ): Promise<void> {
    const now = this.iso();
    const parsed = parseAgentYaml(text);
    const issues: AgentIssue[] = !parsed.ok
      ? parsed.issues
      : parsed.value.id !== agentId
        ? [{ path: "id", code: "agent.id_mismatch", message: `id must match the file name (${agentId})` }]
        : await this.memoryIssues(parsed.value.memories);
    if (!parsed.ok || issues.length > 0) {
      if (!row || row.currentRevision === 0) {
        this.definitionChanges += 1;
        await this.store.recordInvalidNewDefinition(this.owner(), projectKey, agentId, fileHash, issues, now);
      } else {
        this.definitionChanges += 1;
        await this.store.updateDefinitionState(this.owner(), projectKey, agentId, { fileHash, issues, archived: false }, now);
      }
      return;
    }
    const current = row && row.currentRevision > 0 ? await this.store.getRevision(this.owner(), projectKey, agentId, row.currentRevision) : undefined;
    const slug = parsed.value.web_chat.slug;
    const previousSlug = current?.definition.web_chat.slug;
    if (slug !== undefined && slug !== previousSlug) {
      // A link the file names that another agent holds (or, with Host-minted links only, any new link) is refused:
      // the file stays, the agent shows the issue and keeps its current revision, and the rest of the root syncs.
      const slugIssues = this.generatedSlugsOnly ? [SLUG_NOT_GENERATED] : await this.claimSlugByKey(projectKey, agentId, slug);
      if (slugIssues.length > 0) {
        this.definitionChanges += 1;
        if (!row || row.currentRevision === 0) await this.store.recordInvalidNewDefinition(this.owner(), projectKey, agentId, fileHash, slugIssues, now);
        else await this.store.updateDefinitionState(this.owner(), projectKey, agentId, { fileHash, issues: slugIssues, archived: false }, now);
        return;
      }
    }
    if (previousSlug !== undefined && previousSlug !== slug) await this.store.releaseWebChatSlug(this.owner(), projectKey, agentId, previousSlug);
    if (current && sameDefinition(current.definition, parsed.value)) {
      this.definitionChanges += 1;
      await this.store.updateDefinitionState(this.owner(), projectKey, agentId, { fileHash, issues: [], archived: false }, now);
      return;
    }
    this.definitionChanges += 1;
    await this.store.appendRevision(this.owner(), projectKey, {
      definition: parsed.value,
      yaml: text,
      source: "file",
      summary: current ? "Edited outside the console" : "Added outside the console",
      fileHash,
      now,
    });
  }

  /** Write the canonical YAML and record the revision in one step. */
  private async writeRevision(
    projectRoot: string,
    definition: AgentDefinition,
    actor: ChangeActor,
    summary: string | null,
    restoredFrom: number | null = null,
  ): Promise<number> {
    await this.guardRoot(projectRoot);
    const previousSlug = await this.currentSlug(projectRoot, definition.id);
    const slug = definition.web_chat.slug;
    const minted = slug !== undefined && this.mintedSlugs.delete(slug);
    if (slug !== undefined && slug !== previousSlug) {
      const issues = this.generatedSlugsOnly && !minted && actor.source !== "restore" ? [SLUG_NOT_GENERATED] : await this.claimSlug(projectRoot, definition.id, slug);
      if (issues.length > 0) throw new AgentError("agent.invalid", "Agent definition is invalid", issues);
    } else if (slug !== undefined) {
      // A link from before claims were stored is claimed the first time its agent is written; one another agent holds stays theirs.
      await this.claimSlug(projectRoot, definition.id, slug);
    }
    const yaml = serializeAgentDefinition(definition);
    // With the store as the truth, the revision below is the whole write: no file is kept.
    if (!this.storeIsTruth) {
      await mkdir(this.dir(projectRoot), { recursive: true });
      const target = this.file(projectRoot, definition.id);
      this.guardPath(projectRoot, target);
      const temporary = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await writeFile(temporary, yaml);
        await rename(temporary, target);
      } catch (error) {
        if (slug !== undefined && slug !== previousSlug) await this.store.releaseWebChatSlug(this.owner(), agentProjectKey(projectRoot), definition.id, slug).catch(() => undefined);
        throw error;
      }
      this.forgetTree(projectRoot);
    }
    if (previousSlug !== undefined && previousSlug !== slug) {
      await this.store.releaseWebChatSlug(this.owner(), agentProjectKey(projectRoot), definition.id, previousSlug);
    }
    this.definitionChanges += 1;
    const revision = await this.store.appendRevision(this.owner(), agentProjectKey(projectRoot), {
      definition,
      yaml,
      source: actor.source,
      author: actor.author ?? null,
      summary,
      restoredFrom,
      fileHash: sha256(yaml),
      now: this.iso(),
    });
    this.notifyChanged();
    return revision;
  }

  private readonly changeListeners: Array<() => void> = [];

  /** Called after an agent is saved, enabled, disabled, restored or archived, so listeners on channels can follow. */
  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notifyChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // a listener must never break a save
      }
    }
  }

  /** The web chat link of an agent's current revision, if it has one. */
  private async currentSlug(projectRoot: string, agentId: string): Promise<string | undefined> {
    const projectKey = agentProjectKey(projectRoot);
    const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
    if (!row || row.currentRevision === 0) return undefined;
    return (await this.store.getRevision(this.owner(), projectKey, agentId, row.currentRevision))?.definition.web_chat.slug;
  }

  /**
   * Claims a web chat link for this owner's agent, Host-wide. `[]` when the agent holds it now; the
   * `web_chat.slug_taken` issue when another agent (of any owner) holds it. The issue never says who.
   */
  private async claimSlug(projectRoot: string, agentId: string, slug: string): Promise<AgentIssue[]> {
    return this.claimSlugByKey(agentProjectKey(projectRoot), agentId, slug);
  }

  private async claimSlugByKey(projectKey: string, agentId: string, slug: string): Promise<AgentIssue[]> {
    const owner = this.owner();
    const held = await this.store.claimWebChatSlug({ slug, owner, projectKey, agentId, claimedAt: this.iso() });
    return held.owner.id === owner.id && held.projectKey === projectKey && held.agentId === agentId ? [] : [SLUG_TAKEN];
  }

  /**
   * Claims a link the public chat index found carried by this agent alone and claimed by no one, which happens for
   * links saved before claims were stored. True when this agent holds it afterwards.
   */
  async adoptWebChatSlug(projectRoot: string, agentId: string, slug: string): Promise<boolean> {
    return (await this.claimSlug(projectRoot, agentId, slug)).length === 0;
  }

  private async currentRevision(projectRoot: string, agentId: string): Promise<{ row: AgentDefinitionRow; revision: AgentRevision }> {
    const projectKey = agentProjectKey(projectRoot);
    const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
    if (!row || row.currentRevision === 0) throw new AgentError("agent.not_found");
    if (row.archived) throw new AgentError("agent.archived");
    const revision = await this.store.getRevision(this.owner(), projectKey, agentId, row.currentRevision);
    if (!revision) throw new AgentError("agent.revision_not_found");
    return { row, revision };
  }

  /**
   * The revision a new session from `entry` opens on: the one the entry block pins (a number, or a
   * channel resolved now), or the current revision. `current` is the agent's current revision.
   */
  private async entryRevisionOf(projectRoot: string, current: AgentRevision, entry: AgentEntry): Promise<AgentRevision> {
    const ref = entryRevisionRef(current.definition, entry);
    if (ref === undefined) return current;
    const projectKey = agentProjectKey(projectRoot);
    let number: number;
    if ("channel" in ref) {
      const found = await this.channels?.getChannel(this.owner(), { kind: "agent", projectKey, agentId: current.agentId }, ref.channel);
      if (!found || typeof found.revision !== "number") {
        throw new AgentError("agent.revision_not_found", `Channel "${ref.channel}" is not published for agent ${current.agentId}`);
      }
      number = found.revision;
    } else {
      number = ref.revision;
    }
    if (number === current.revision) return current;
    const pinned = await this.store.getRevision(this.owner(), projectKey, current.agentId, number);
    if (!pinned) throw new AgentError("agent.revision_not_found", `Revision ${number} of agent ${current.agentId} is not stored`);
    return pinned;
  }

  /** The revision number a new session from this entry point would open on now. Delivery checks compare against it. */
  async entryRevision(projectRoot: string, agentId: string, entry: AgentEntry): Promise<number> {
    const { revision: current } = await this.currentRevision(projectRoot, agentId);
    return (await this.entryRevisionOf(projectRoot, current, entry)).revision;
  }

  /* ---------- reads ---------- */

  private async summarize(projectKey: string, row: AgentDefinitionRow, pending: Map<string, number>): Promise<AgentSummary> {
    const revision = row.currentRevision > 0 ? await this.store.getRevision(this.owner(), projectKey, row.agentId, row.currentRevision) : undefined;
    const definition = revision?.definition;
    const since = new Date(this.now().getTime() - RECENT_WINDOW_MS).toISOString();
    const sessionIssues = await this.stalePinnedSessionIssues(projectKey, row.agentId);
    return {
      id: row.agentId,
      name: definition?.name ?? row.agentId,
      description: definition?.description ?? null,
      enabled: definition?.enabled ?? false,
      revision: row.currentRevision,
      issues: [...row.issues, ...sessionIssues, ...(definition?.enabled ? openChannelIssues(definition) : [])],
      model: definition?.model ?? null,
      tools: {
        builtin: definition?.tools.builtin ?? [],
        builtinTools: definition?.tools.builtin_tools ?? [],
        mcpServers: Object.keys(definition?.tools.mcp ?? {}),
        skills: definition?.tools.skills ?? [],
        browser: definition?.tools.browser ?? false,
      },
      askFirst: definition ? effectiveAskFirst(definition) : [],
      channelConnection: definition?.channel?.connection_id ?? null,
      scheduleCron: definition?.schedule?.cron ?? null,
      subAgents: definition?.sub_agents ?? [],
      capture: definition?.observability.capture ?? null,
      webChatUrl: definition?.web_chat.enabled && definition.web_chat.slug && !isCapabilityDisabledByHost("public_inbound") ? `/chat/${definition.web_chat.slug}` : null,
      webChatNote: definition ? publicChatVisitorNote(definition) : null,
      stats: await this.store.sessionStats(this.owner(), projectKey, row.agentId, since),
      pendingApprovals: pending.get(row.agentId) ?? 0,
      updatedAt: row.updatedAt,
    };
  }

  private async stalePinnedSessionIssues(projectKey: string, agentId: string): Promise<AgentIssue[]> {
    for (const session of (await this.store.listSessions(this.owner(), projectKey, agentId, { limit: 50, status: "open" })).sessions) {
      const revision = await this.store.getRevision(this.owner(), projectKey, agentId, session.revision);
      if (!revision) continue;
      const stale = stageflowStaleIssues(revision.definition);
      if (stale.length === 0) continue;
      return stale.map((issue) => ({ ...issue, path: issue.path || `sessions.${session.id}` }));
    }
    for (const status of ["running", "waiting"] as const) {
      for (const session of (await this.store.listSessions(this.owner(), projectKey, agentId, { limit: 50, status })).sessions) {
        const revision = await this.store.getRevision(this.owner(), projectKey, agentId, session.revision);
        if (!revision) continue;
        const stale = stageflowStaleIssues(revision.definition);
        if (stale.length === 0) continue;
        return stale.map((issue) => ({ ...issue, path: issue.path || `sessions.${session.id}` }));
      }
    }
    return [];
  }

  private async pendingByAgent(projectKey: string): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const approval of await this.store.listPendingApprovals(this.owner(), projectKey)) {
      counts.set(approval.agentId, (counts.get(approval.agentId) ?? 0) + 1);
    }
    return counts;
  }

  async list(projectRoot: string): Promise<AgentSummary[]> {
    return this.agentAwait(() =>
      this.exclusive(projectRoot, async () => {
        await this.sync(projectRoot);
        const projectKey = agentProjectKey(projectRoot);
        await this.expireApprovals();
        const pending = await this.pendingByAgent(projectKey);
        const definitions = await this.store.listDefinitions(this.owner(), projectKey);
        const visible = definitions.filter((row) => !row.archived);
        return Promise.all(visible.map((row) => this.summarize(projectKey, row, pending)));
      }),
    );
  }

  async get(projectRoot: string, agentId: string): Promise<AgentDetail> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
      if (!row) throw new AgentError("agent.not_found");
      const revision = row.currentRevision > 0 ? await this.store.getRevision(this.owner(), projectKey, agentId, row.currentRevision) : undefined;
      return {
        agent: await this.summarize(projectKey, row, await this.pendingByAgent(projectKey)),
        definition: revision?.definition ?? null,
        yaml: revision?.yaml ?? null,
        warnings: revision ? await this.warningsFor(projectRoot, revision.definition) : [],
      };
    });
  }

  /** The definition a session is pinned to. */
  async definitionAt(projectRoot: string, agentId: string, revision: number): Promise<AgentDefinition> {
    return this.agentAwait(async () => {
      const found = await this.store.getRevision(this.owner(), agentProjectKey(projectRoot), agentId, revision);
      if (!found) throw new AgentError("agent.revision_not_found");
      return found.definition;
    });
  }

  /** The pinned definition, with an eval session's overrides applied. Real sessions get it unchanged. */
  private async effectiveDefinition(projectRoot: string, session: AgentSession): Promise<AgentDefinition> {
    let base = await this.definitionAt(projectRoot, session.agentId, session.revision);
    if (isPinnedSession(session)) {
      // A pin freezes instructions, model and tools. Who may reach the agent stays the current revision's call.
      const { revision: current } = await this.currentRevision(projectRoot, session.agentId);
      base = withCurrentAccess(base, current.definition);
    }
    return isEvalSession(session) ? applyEvalOverrides(base, this.evalOverrides.get(session.id) ?? {}) : base;
  }

  /** The overrides an eval session was opened with (sub-agent sessions inherit them), or undefined for a real session. */
  evalOverridesOf(sessionId: string): EvalSessionOverrides | undefined {
    return this.evalOverrides.get(sessionId);
  }

  /** Every eval session below this one (sub-agents and theirs). */
  async listChildSessions(sessionId: string): Promise<AgentSession[]> {
    return await this.store.listChildSessions(this.owner(), sessionId);
  }

  /** Delete eval sessions and everything below them. Refuses a session that is not an eval session. */
  async deleteEvalSessions(projectRoot: string, sessionIds: string[]): Promise<string[]> {
    const roots = await Promise.all(sessionIds.map((sessionId) => this.sessionInProject(projectRoot, sessionId)));
    const refused = roots.find((session) => !isEvalSession(session));
    if (refused) throw new AgentError("agent.invalid", `Session ${refused.id} is not an eval session`);
    const all = new Set<string>(roots.map((session) => session.id));
    for (const root of roots) for (const child of await this.store.listChildSessions(this.owner(), root.id)) all.add(child.id);
    const ids = [...all];
    if (this.purgeArtifacts) await this.purgeArtifacts(ids);
    await this.store.deleteSessions(this.owner(), ids);
    for (const sessionId of ids) this.evalOverrides.delete(sessionId);
    return ids;
  }

  /**
   * Boot cleanup of eval sessions: those of the given (recovered) eval runs, and older root sessions no eval result
   * references. Returns how many sessions were deleted, descendants included.
   */
  async sweepEvalSessions(input: { runIds: string[]; olderThanMs: number; isReferenced: (sessionId: string) => Promise<boolean> | boolean }): Promise<number> {
    const roots = new Map<string, AgentSession>();
    for (const session of await this.store.listEvalRootSessions(this.owner(), { sourceRefs: input.runIds })) roots.set(session.id, session);
    const cutoff = new Date(this.clockMs() - input.olderThanMs).toISOString();
    for (const session of await this.store.listEvalRootSessions(this.owner(), { createdBefore: cutoff })) {
      if (!roots.has(session.id) && !(await input.isReferenced(session.id))) roots.set(session.id, session);
    }
    const all = new Set<string>();
    for (const root of roots.values()) {
      all.add(root.id);
      for (const child of await this.store.listChildSessions(this.owner(), root.id)) all.add(child.id);
    }
    const ids = [...all];
    if (this.purgeArtifacts) await this.purgeArtifacts(ids);
    await this.store.deleteSessions(this.owner(), ids);
    for (const sessionId of ids) this.evalOverrides.delete(sessionId);
    return ids.length;
  }

  /** Forget a finished eval session's in-memory overrides. The rows stay readable. */
  forgetEvalSession(sessionId: string): void {
    this.evalOverrides.delete(sessionId);
  }

  /* ---------- validation ---------- */

  private async warningsFor(projectRoot: string, definition: AgentDefinition): Promise<AgentIssue[]> {
    const warnings: AgentIssue[] = [...stageflowDefinitionValidation(definition).warnings, ...(await this.publicWebChatIssues(projectRoot, definition))];
    if (definition.web_chat.enabled && !definition.web_chat.slug) {
      warnings.push({ path: "web_chat.slug", code: "agent.web_chat_slug_missing", message: "Web chat has no link yet; save the agent in the console to generate one" });
    }
    if (definition.web_chat.enabled) {
      const readsChats = grantedStageflowTools(definition.tools.stageflow).filter((tool) => CONVERSATION_READING_TOOLS.has(tool));
      if (readsChats.length > 0) {
        warnings.push({
          path: "tools.stageflow",
          code: "agent.web_chat_reads_conversations",
          message: `Web chat is on and this agent can read every agent's sessions (${readsChats.join(", ")}), including what customers wrote`,
        });
      }
    }
    if (grantedBuiltinTools(definition).includes("bash")) {
      warnings.push({
        path: "tools.builtin",
        code: "agent.shell_not_path_confined",
        message: "Shell access is not path-confined: this agent can change agent definitions and Stageflow state through bash even though file tools are blocked from them. Every shell command waits for approval",
      });
    }
    if (definition.model.backend === "claude") {
      warnings.push({ path: "model.backend", code: "agent.backend_unavailable", message: "Agents run on Pi today; sessions on the claude backend fail" });
    }
    if (definition.execution === "sandbox") {
      warnings.push({ path: "execution", code: "agent.sandbox_unavailable", message: "No sandbox runner is installed; sessions on this agent fail" });
    }
    if (definition.model.id) {
      const info = await this.environment.modelInfo?.(definition.model.id);
      if (info && !info.known) {
        warnings.push({ path: "model.id", code: "agent.model_unknown", message: `${definition.model.id} is not listed by a connected provider; it will still be tried` });
      } else if (info?.nativeTools) {
        warnings.push({ path: "model.id", code: "agent.model_native_tools", message: "This provider runs its own file and shell tools, so grants and approvals cannot hold; sessions fail unless the Host opts in" });
      }
    }
    const servers = Object.keys(definition.tools.mcp);
    if (servers.length > 0) {
      const known = await this.environment.mcpServerNames(projectRoot);
      for (const server of servers) {
        if (known && !known.includes(server)) {
          warnings.push({
            path: `tools.mcp.${server}`,
            code: "agent.mcp_server_unknown",
            message: `${server} is not in the project .mcp.json or the servers saved from the console`,
          });
        }
      }
    }
    if (definition.tools.skills.length > 0) {
      const known = await this.environment.skillNames(projectRoot);
      definition.tools.skills.forEach((skill, index) => {
        if (known && !known.includes(skill)) {
          warnings.push({ path: `tools.skills.${index}`, code: "agent.skill_unknown", message: `Skill ${skill} not found` });
        }
      });
    }
    if (definition.sub_agents.length > 0) {
      const projectKey = agentProjectKey(projectRoot);
      for (const [index, agentId] of definition.sub_agents.entries()) {
        const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
        if (!row || row.archived || row.currentRevision === 0) {
          warnings.push({ path: `sub_agents.${index}`, code: "agent.sub_agent_unknown", message: `No agent named ${agentId}` });
        }
      }
    }
    if (definition.channel) {
      const known = await this.environment.connectionIds();
      if (known && !known.includes(definition.channel.connection_id)) {
        warnings.push({ path: "channel.connection_id", code: "agent.connection_unknown", message: `Connection ${definition.channel.connection_id} not found` });
      }
      if (definition.channel.allow_from.length === 0) {
        warnings.push({ path: "channel.allow_from", code: "agent.channel_nobody_allowed", message: "Nobody is allowed to message this agent yet. Add the people or domains it should answer." });
      } else if (openToAnyone(definition.channel.allow_from)) {
        warnings.push({ path: "channel.allow_from", code: "agent.channel_open_to_anyone", message: "Anyone who can reach this connection can talk to this agent" });
      }
      // Shown as a warning while the agent is off; it cannot be enabled like this.
      warnings.push(...openChannelIssues(definition));
      if (definition.channel.allow_from.some(isUsernameEntry)) {
        warnings.push({ path: "channel.allow_from", code: "agent.channel_username_entry", message: "A Telegram @username can change hands. Use the person's numeric user id instead; the Host log shows it when they write." });
      }
    }
    if (definition.approvals.approvers.channel_ids.length > 0) {
      warnings.push({
        path: "approvals.approvers.channel_ids",
        code: "agent.channel_approvers_unused",
        message: "Approving from a chat channel is not supported yet; these ids are ignored and approvals are decided in the console",
      });
    }
    return warnings;
  }

  /**
   * Web chat defaults and links: a new agent starts with web chat on (off when the Host turns `public_inbound` off), an enabled block without a link
   * gets one, and `slug: ""` asks for a new link (rotate). Previews never mint links.
   */
  private prepareWebChat(raw: unknown, mode: "create" | "save" | "preview"): unknown {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
    const input = { ...(raw as Record<string, unknown>) };
    let block = input.web_chat;
    if (block === undefined && mode === "create") block = { enabled: !isCapabilityDisabledByHost("public_inbound") };
    if (typeof block !== "object" || block === null || Array.isArray(block)) return mode === "create" ? { ...input, web_chat: block } : raw;
    const webChat = { ...(block as Record<string, unknown>) };
    const wantsLink = webChat.enabled === true && (webChat.slug === undefined || webChat.slug === "");
    if (webChat.slug === "") delete webChat.slug;
    if (wantsLink && mode !== "preview") {
      const minted = newWebChatSlug();
      this.mintedSlugs.add(minted);
      // A write that failed before using its link never consumes it; keep only the latest few.
      if (this.mintedSlugs.size > 256) this.mintedSlugs.delete(this.mintedSlugs.values().next().value!);
      webChat.slug = minted;
    }
    return { ...input, web_chat: webChat };
  }

  /** The enabled agent a public link points at, or null. */
  async findWebChatAgent(projectRoot: string, slug: string): Promise<{ agentId: string; definition: AgentDefinition } | null> {
    const found = (await this.webChatSlugClaims(projectRoot)).find((claim) => claim.servable && claim.definition.web_chat.slug === slug);
    return found ? { agentId: found.agentId, definition: found.definition } : null;
  }

  /**
   * Every agent of the project whose current revision carries a web chat link it holds or nobody holds, in
   * definition order: enabled or not, web chat on or off, archived or not. `servable` is true for an enabled, unarchived agent with web chat on. A link
   * stays claimed by its agent while that agent is switched off or archived, so no other agent can take it over.
   */
  async webChatSlugClaims(projectRoot: string): Promise<Array<{ agentId: string; definition: AgentDefinition; servable: boolean; held: boolean }>> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const owner = this.owner();
      const found: Array<{ agentId: string; definition: AgentDefinition; servable: boolean; held: boolean }> = [];
      for (const row of await this.store.listDefinitions(owner, projectKey)) {
        if (row.currentRevision === 0) continue;
        const definition = (await this.store.getRevision(owner, projectKey, row.agentId, row.currentRevision))?.definition;
        const slug = definition?.web_chat.slug;
        if (!definition || !slug) continue;
        // The Host-wide claim decides: a link another agent holds is not this agent's. Unclaimed links are from
        // before claims were stored (`held: false`); the public chat index claims them when only one agent carries them.
        const holder = await this.store.getWebChatSlugClaim(slug);
        const held = holder !== undefined && holder.owner.id === owner.id && holder.projectKey === projectKey && holder.agentId === row.agentId;
        if (holder !== undefined && !held) continue;
        found.push({ agentId: row.agentId, definition, servable: !row.archived && definition.enabled && definition.web_chat.enabled, held });
      }
      return found;
    });
  }

  /** Fills a missing id from the agent's name so callers never have to choose one. */
  private async withGeneratedId(projectRoot: string, raw: unknown): Promise<unknown> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
    const input = raw as Record<string, unknown>;
    if (typeof input.id === "string" && input.id.length > 0) return raw;
    if (typeof input.name !== "string" || input.name.trim().length === 0) return raw;
    const projectKey = agentProjectKey(projectRoot);
    const id = await generateAgentId(input.name, async (candidate) => {
      if (await this.store.getDefinition(this.owner(), projectKey, candidate)) return true;
      if (this.storeIsTruth) return false;
      return access(this.file(projectRoot, candidate)).then(
        () => true,
        () => false,
      );
    });
    return { ...input, id };
  }

  /** One connection answers for one agent: another agent already on this connection is an error. */
  private async channelConflicts(projectRoot: string, definition: AgentDefinition): Promise<AgentIssue[]> {
    const connectionId = definition.channel?.connection_id;
    if (!connectionId) return [];
    const projectKey = agentProjectKey(projectRoot);
    const identityOf = async (id: string) => (await this.environment.connectionIdentity?.(id).catch(() => undefined)) ?? `connection:${id}`;
    const mine = await identityOf(connectionId);
    const definitions = (await this.store.listDefinitions(this.owner(), projectKey)).filter(
      (row) => !row.archived && row.currentRevision > 0 && row.agentId !== definition.id,
    );
    const others = [];
    for (const row of definitions) {
      const revision = await this.store.getRevision(this.owner(), projectKey, row.agentId, row.currentRevision);
      others.push({ agentId: row.agentId, connection: revision?.definition.channel?.connection_id });
    }
    for (const other of others) {
      if (!other.connection) continue;
      if (other.connection === connectionId) {
        return [{ path: "channel.connection_id", code: "agent.channel_in_use", message: `${connectionId} already answers for the agent ${other.agentId}. An agent has one channel and a connection has one agent.` }];
      }
      if ((await identityOf(other.connection)) === mine) {
        return [{ path: "channel.connection_id", code: "agent.channel_in_use", message: `${connectionId} reaches the same inbox or line as ${other.connection}, which ${other.agentId} already answers. One inbox has one agent.` }];
      }
    }
    return [];
  }

  private async functionAttachmentIssues(projectRoot: string, definition: AgentDefinition): Promise<AgentIssue[]> {
    const entries = definition.tools.functions ?? [];
    if (entries.length === 0) return [];
    const found = await attachmentIssuesFromFiles(
      projectRoot,
      entries.map((entry) => ({ kind: "tool" as const, id: entry.id, grants: entry.grants })),
    );
    return found.map((item) => ({
      path: item.path ? `tools.functions.${item.path}` : "tools.functions",
      code: item.code,
      message: item.message,
    }));
  }

  private async publicWebChatIssues(projectRoot: string, definition: AgentDefinition): Promise<AgentIssue[]> {
    const projectKey = agentProjectKey(projectRoot);
    return publicToolsIdentityIssues(definition, async (id) => {
      const row = await this.store.getDefinition(this.owner(), projectKey, id);
      if (!row || row.currentRevision === 0) return null;
      return (await this.store.getRevision(this.owner(), projectKey, id, row.currentRevision))?.definition ?? null;
    });
  }

  private async channelConsumerPublicationIssues(projectRoot: string, definition: AgentDefinition): Promise<AgentIssue[]> {
    const publication = this.getConsumerPublication?.();
    if (!publication) {
      if (definition.channel?.access === "authenticated") {
        return [{ path: "channel.access", code: "identity.setup_required", message: "Protected channel needs identity, a channel connection, and only declared customer resource tools" }];
      }
      return [];
    }
    return consumerChannelIssues(definition, {
      hasConsumerAuthorization: publication.identityEnabled,
      hasChannelConnection: publication.hasChannelConnection,
      loadSubAgent: async (id) => {
        try {
          return (await this.get(projectRoot, id)).definition;
        } catch {
          return null;
        }
      },
    });
  }

  async validate(projectRoot: string, rawInput: unknown): Promise<ValidationResult> {
    const raw = this.prepareWebChat(await this.withGeneratedId(projectRoot, rawInput), "preview");
    const accepted = await this.acceptAgent(projectRoot, raw);
    if ("issues" in accepted) return { definition: null, issues: accepted.issues, warnings: [], yaml: null };
    const parsed = { ok: true as const, value: accepted.definition };
    const conflicts = await this.channelConflicts(projectRoot, parsed.value);
    const missing = await this.memoryIssues(parsed.value.memories);
    const functions = await this.functionAttachmentIssues(projectRoot, parsed.value);
    const open = parsed.value.enabled ? openChannelIssues(parsed.value) : [];
    const channelConsumer = parsed.value.enabled ? await this.channelConsumerPublicationIssues(projectRoot, parsed.value) : [];
    if (conflicts.length > 0 || missing.length > 0 || functions.length > 0 || open.length > 0 || channelConsumer.length > 0) {
      return { definition: null, issues: [...conflicts, ...missing, ...functions, ...open, ...channelConsumer], warnings: [], yaml: null };
    }
    return {
      definition: parsed.value,
      issues: [],
      warnings: await this.warningsFor(projectRoot, parsed.value),
      yaml: serializeAgentDefinition(parsed.value),
    };
  }

  private async acceptOrThrow(projectRoot: string, raw: unknown): Promise<AgentDefinition> {
    const accepted = await this.acceptAgent(projectRoot, raw);
    if ("issues" in accepted) throw new AgentError("agent.invalid", "Agent definition is invalid", accepted.issues);
    return accepted.definition;
  }

  private async acceptAgent(
    projectRoot: string,
    raw: unknown,
  ): Promise<{ definition: AgentDefinition } | { issues: AgentIssue[] }> {
    const parsed = parseAgentDefinition(raw);
    if (parsed.ok) {
      const stale = await this.staleFunctionToolNames(projectRoot, parsed.value, raw);
      if (stale.length > 0) return { issues: stale };
      return { definition: parsed.value };
    }
    if (!isPlainRecord(raw) || !parsed.issues.every((issue) => issue.code === "agent.ask_first_not_granted")) {
      return { issues: parsed.issues };
    }
    const approvals = isPlainRecord(raw.approvals) ? raw.approvals : {};
    const names = Array.isArray(approvals.ask_first)
      ? approvals.ask_first.filter((name): name is string => typeof name === "string")
      : [];
    const retry = parseAgentDefinition({ ...raw, approvals: { ...approvals, ask_first: [] } });
    if (!retry.ok || (retry.value.tools.functions?.length ?? 0) === 0) return { issues: parsed.issues };
    const current = await currentFunctionToolNames(projectRoot, retry.value);
    const issues: AgentIssue[] = [];
    names.forEach((name, index) => {
      if (isToolGranted(retry.value, name) || current.has(name)) return;
      if (isBareToolName(name) && !BUILTIN_TOOL_IDS.includes(name)) {
        issues.push({
          path: `approvals.ask_first.${index}`,
          code: "agent.function_tool_renamed",
          message: `${name} is not the current name of an attached function tool`,
        });
        return;
      }
      issues.push({
        path: `approvals.ask_first.${index}`,
        code: "agent.ask_first_not_granted",
        message: `${name} is not a tool this agent is granted`,
      });
    });
    issues.push(...(await this.staleFunctionToolNames(projectRoot, retry.value, raw, current)));
    if (issues.length > 0) return { issues };
    return { definition: { ...retry.value, approvals: { ...retry.value.approvals, ask_first: names } } };
  }

  private async staleFunctionToolNames(
    projectRoot: string,
    definition: AgentDefinition,
    raw: unknown,
    known?: Set<string>,
  ): Promise<AgentIssue[]> {
    if ((definition.tools.functions?.length ?? 0) === 0) return [];
    const current = known ?? (await currentFunctionToolNames(projectRoot, definition));
    const names = await citedReadOnlyToolNames(projectRoot, raw);
    return names.flatMap((name) =>
      isBareToolName(name) && !BUILTIN_TOOL_IDS.includes(name) && !current.has(name)
        ? [{
            path: "read_only_tools",
            code: "agent.function_tool_renamed",
            message: `${name} is not the current name of an attached function tool`,
          }]
        : [],
    );
  }

  /* ---------- writes ---------- */

  /** Whether this agent, or one it delegates to, is granted a tool that needs `manage`. */
  holdsManageTools(projectRoot: string, definition: AgentDefinition): Promise<boolean> {
    return agentHoldsManageTools(this.store, this.owner(), agentProjectKey(projectRoot), definition);
  }

  /**
   * Turns that no person starts run with no scope limit, so only `manage` may write or turn on an agent that
   * holds manage tools.
   */
  private async requireMayAuthor(projectRoot: string, definition: AgentDefinition): Promise<void> {
    if (callerMay("manage") || !(await this.holdsManageTools(projectRoot, definition))) return;
    throw new AgentError("agent.insufficient_scope", "insufficient_scope: an agent with tools that need the manage scope needs it to change");
  }

  async create(projectRoot: string, rawInput: unknown, actor: ChangeActor): Promise<AgentDetail> {
    const definition = await this.acceptOrThrow(projectRoot, this.prepareWebChat(await this.withGeneratedId(projectRoot, rawInput), "create"));
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      await this.requireMayAuthor(projectRoot, definition);
      refuseSwitchedOffGrants(definition);
      const conflicts = await this.channelConflicts(projectRoot, definition);
      const missing = await this.memoryIssues(definition.memories);
      const functions = await this.functionAttachmentIssues(projectRoot, definition);
      const channelConsumer = definition.enabled ? await this.channelConsumerPublicationIssues(projectRoot, definition) : [];
      if (conflicts.length > 0 || missing.length > 0 || functions.length > 0 || channelConsumer.length > 0) {
        throw new AgentError("agent.invalid", "Agent definition is invalid", [...conflicts, ...missing, ...functions, ...channelConsumer]);
      }
      const existing = await this.store.getDefinition(this.owner(), agentProjectKey(projectRoot), definition.id);
      const onDisk = this.storeIsTruth ? false : await access(this.file(projectRoot, definition.id)).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      if (onDisk || (existing && !existing.archived)) {
        throw new AgentError("agent.exists", nameInUse("Agent", definition.id));
      }
      // A new agent always starts disabled (R1); enabling is its own revision.
      await this.writeRevision(projectRoot, { ...definition, enabled: false }, actor, "Created");
    });
    return this.get(projectRoot, definition.id);
  }

  async save(
    projectRoot: string,
    agentId: string,
    input: { baseRevision: number; definition: unknown; summary?: string | null },
    actor: ChangeActor,
  ): Promise<AgentDetail> {
    // A client that leaves `web_chat` out (CLI, MCP, scripts) keeps the agent's current link and limits.
    let incoming = input.definition;
    if (typeof incoming === "object" && incoming !== null && !Array.isArray(incoming) && (incoming as Record<string, unknown>).web_chat === undefined) {
      const projectKey = agentProjectKey(projectRoot);
      const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
      const current = row && row.currentRevision > 0 ? (await this.store.getRevision(this.owner(), projectKey, agentId, row.currentRevision))?.definition : undefined;
      if (current) incoming = { ...(incoming as Record<string, unknown>), web_chat: current.web_chat };
    }
    const definition = await this.acceptOrThrow(projectRoot, this.prepareWebChat(incoming, "save"));
    if (definition.id !== agentId) {
      throw new AgentError("agent.invalid", "The id cannot change", [
        { path: "id", code: "agent.id_immutable", message: "The id is fixed after creation" },
      ]);
    }
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const { row, revision } = await this.currentRevision(projectRoot, agentId);
      if (row.currentRevision !== input.baseRevision) throw new AgentError("agent.conflict");
      await this.requireMayAuthor(projectRoot, definition);
      refuseSwitchedOffGrants(definition, revision.definition);
      const conflicts = await this.channelConflicts(projectRoot, definition);
      const missing = await this.memoryIssues(definition.memories);
      const functions = await this.functionAttachmentIssues(projectRoot, definition);
      const open = definition.enabled ? openChannelIssues(definition) : [];
      const channelConsumer = definition.enabled ? await this.channelConsumerPublicationIssues(projectRoot, definition) : [];
      if (conflicts.length > 0 || missing.length > 0 || functions.length > 0 || open.length > 0 || channelConsumer.length > 0) {
        throw new AgentError("agent.invalid", "Agent definition is invalid", [...conflicts, ...missing, ...functions, ...open, ...channelConsumer]);
      }
      if (sameDefinition(revision.definition, definition)) return;
      await this.writeRevision(projectRoot, definition, actor, input.summary?.trim() || null);
    });
    return this.get(projectRoot, agentId);
  }

  async setEnabled(projectRoot: string, agentId: string, enabled: boolean, actor: ChangeActor): Promise<AgentDetail> {
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const { row, revision } = await this.currentRevision(projectRoot, agentId);
      if (enabled) await this.requireMayAuthor(projectRoot, revision.definition);
      const channelConsumer = enabled ? await this.channelConsumerPublicationIssues(projectRoot, revision.definition) : [];
      const missing = enabled ? [...(await this.memoryIssues(revision.definition.memories)), ...openChannelIssues(revision.definition), ...channelConsumer] : [];
      if (enabled && (row.issues.length > 0 || missing.length > 0)) {
        throw new AgentError("agent.invalid", "Fix the agent file before enabling it", [...row.issues, ...missing]);
      }
      if (revision.definition.enabled === enabled) return;
      await this.writeRevision(projectRoot, { ...revision.definition, enabled }, actor, enabled ? "Enabled" : "Disabled");
    });
    return this.get(projectRoot, agentId);
  }

  private readonly archiveListeners: Array<(agentId: string, sessionIds: string[]) => void> = [];

  /** Called after an agent is archived with the ids of its sessions, so a runtime can let go of what it holds for them. */
  onArchived(listener: (agentId: string, sessionIds: string[]) => void): void {
    this.archiveListeners.push(listener);
  }

  /** Remove the file; history stays readable (R5). */
  async archive(projectRoot: string, agentId: string): Promise<void> {
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const row = await this.store.getDefinition(this.owner(), agentProjectKey(projectRoot), agentId);
      if (!row || row.archived) throw new AgentError("agent.not_found");
      if (!this.storeIsTruth) {
        this.forgetTree(projectRoot);
        this.guardPath(projectRoot, this.file(projectRoot, agentId));
        await rm(this.file(projectRoot, agentId), { force: true });
      }
      this.definitionChanges += 1;
      await this.store.updateDefinitionState(this.owner(), agentProjectKey(projectRoot), agentId, { archived: true, fileHash: null }, this.iso());
    });
    const sessionIds = await this.store.sessionIdsOf(this.owner(), agentProjectKey(projectRoot), agentId);
    for (const listener of this.archiveListeners) {
      try {
        listener(agentId, sessionIds);
      } catch {
        // a listener must never break an archive
      }
    }
    this.notifyChanged();
  }

  /* ---------- revisions ---------- */

  async listRevisions(projectRoot: string, agentId: string): Promise<AgentRevisionMeta[]> {
    return this.agentAwait(() =>
      this.exclusive(projectRoot, async () => {
        await this.sync(projectRoot);
        const projectKey = agentProjectKey(projectRoot);
        if (!await this.store.getDefinition(this.owner(), projectKey, agentId)) throw new AgentError("agent.not_found");
        return await this.store.listRevisions(this.owner(), projectKey, agentId);
      }),
    );
  }

  async getRevision(projectRoot: string, agentId: string, revision: number): Promise<AgentRevision> {
    return this.agentAwait(async () => {
      const found = await this.store.getRevision(this.owner(), agentProjectKey(projectRoot), agentId, revision);
      if (!found) throw new AgentError("agent.revision_not_found");
      return found;
    });
  }

  async diffRevisions(projectRoot: string, agentId: string, from: number, to: number): Promise<DiffLine[]> {
    return this.agentAwait(async () => {
      const [before, after] = await Promise.all([
        this.getRevision(projectRoot, agentId, from),
        this.getRevision(projectRoot, agentId, to),
      ]);
      return diffLines(before.yaml, after.yaml);
    });
  }

  /** Re-save an old revision as the newest one. Enabled state stays as it is now. */
  async restore(
    projectRoot: string,
    agentId: string,
    input: { revision: number; baseRevision: number },
    actor: ChangeActor,
  ): Promise<AgentDetail> {
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const { row, revision: current } = await this.currentRevision(projectRoot, agentId);
      if (row.currentRevision !== input.baseRevision) throw new AgentError("agent.conflict");
      const target = await this.store.getRevision(this.owner(), agentProjectKey(projectRoot), agentId, input.revision);
      if (!target) throw new AgentError("agent.revision_not_found");
      const restored = parseAgentDefinition(target.definition);
      if (!restored.ok) throw new AgentError("agent.invalid", "That revision is invalid", restored.issues);
      const definition = { ...restored.value, enabled: current.definition.enabled };
      await this.requireMayAuthor(projectRoot, definition);
      refuseSwitchedOffGrants(definition, current.definition);
      if (sameDefinition(definition, current.definition)) return;
      await this.writeRevision(
        projectRoot,
        definition,
        { ...actor, source: "restore" },
        `Restored v${input.revision}`,
        input.revision,
      );
    });
    return this.get(projectRoot, agentId);
  }

  /* ---------- sessions ---------- */

  async openSession(
    projectRoot: string,
    agentId: string,
    input: { source: string; sourceRef?: string | null; threadKey?: string | null; title?: string | null; eval?: EvalSessionOverrides },
  ): Promise<AgentSession> {
    if (input.eval && input.source !== EVAL_SESSION_SOURCE) throw new AgentError("agent.invalid", "Eval overrides need an eval session");
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const isEval = input.source === EVAL_SESSION_SOURCE;
      const projectKey = agentProjectKey(projectRoot);
      const row = await this.store.getDefinition(this.owner(), projectKey, agentId);
      if (row && row.issues.length > 0) {
        throw new AgentError("agent.invalid", "Fix the agent definition before opening a session", row.issues);
      }
      const { revision: current } = await this.currentRevision(projectRoot, agentId);
      let revision = await this.entryRevisionOf(projectRoot, current, entryOfSource(input.source));
      if (input.eval?.revision !== undefined && input.eval.revision !== current.revision) {
        const pinned = await this.store.getRevision(this.owner(), agentProjectKey(projectRoot), agentId, input.eval.revision);
        if (!pinned) throw new AgentError("agent.revision_not_found");
        revision = pinned;
      }
      // Whether the agent is on is the current revision's call, whatever revision an entry point pins.
      if (!isEval && !current.definition.enabled) throw new AgentError("agent.disabled");
      const now = this.iso();
      const session: AgentSession = {
        id: id("ses"),
        agentId,
        revision: revision.revision,
        currentRevisionAtOpen: current.revision,
        backend: revision.definition.model.backend,
        status: "open",
        source: input.source,
        sourceRef: input.sourceRef ?? null,
        threadKey: input.threadKey ?? null,
        title: input.title ?? null,
        createdAt: now,
        updatedAt: now,
      };
      await this.store.insertSession(this.owner(), agentProjectKey(projectRoot), session);
      if (isEval) this.evalOverrides.set(session.id, input.eval ?? {});
      const functionIds = (revision.definition.tools.functions ?? []).map((item) => item.id);
      if (functionIds.length > 0 && this.functions) {
        await this.functions.pinSession(projectRoot, session.id, functionIds);
      }
      return session;
    });
  }

  /** Id of the session's pending approval, if a turn is waiting on a person. */
  async pendingApprovalFor(_projectRoot: string, sessionId: string): Promise<string | null> {
    return (await this.store.listApprovals(this.owner(), sessionId)).find((approval) => approval.status === "pending")?.id ?? null;
  }

  async listSessionsForRef(projectRoot: string, agentId: string, source: string, sourceRef: string, limit: number, includeEval?: boolean): Promise<AgentSession[]> {
    return await this.store.listSessionsForRef(this.owner(), agentProjectKey(projectRoot), agentId, source, sourceRef, limit, includeEval);
  }

  private async sessionInProject(projectRoot: string, sessionId: string): Promise<AgentSession> {
    const session = await this.store.getSession(this.owner(), sessionId);
    if (!session || session.projectKey !== agentProjectKey(projectRoot)) {
      throw new AgentError("agent.session_not_found");
    }
    return session;
  }

  async getSession(projectRoot: string, sessionId: string): Promise<AgentSessionDetail> {
    await this.expireApprovals();
    const session = await this.sessionInProject(projectRoot, sessionId);
    const approvals = await this.store.listApprovals(this.owner(), sessionId);
    return {
      session: (await this.store.getSession(this.owner(), sessionId))!,
      messages: await this.store.listMessages(this.owner(), sessionId),
      turns: await this.store.listTurns(this.owner(), sessionId),
      spans: await this.store.listSpansForSession(this.owner(), sessionId),
      approvals,
      pendingApproval: approvals.find((approval) => approval.status === "pending") ?? null,
      evalScores: await this.store.listEvalScores(this.owner(), session.id),
      deliveries: await this.store.listDeliveries(this.owner(), sessionId),
    };
  }

  async listSessions(
    projectRoot: string,
    agentId: string,
    query: SessionQuery,
  ): Promise<{ sessions: AgentSessionListItem[]; nextCursor: string | null; stats: SessionStats }> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      if (!await this.store.getDefinition(this.owner(), projectKey, agentId)) throw new AgentError("agent.not_found");
      await this.expireApprovals();
      const since = new Date(this.now().getTime() - RECENT_WINDOW_MS).toISOString();
      return {
        ...await this.store.listSessions(this.owner(), projectKey, agentId, query),
        stats: await this.store.sessionStats(this.owner(), projectKey, agentId, since, query.includeEval),
      };
    });
  }

  /** Sessions of every agent in the project (or of one, when `agentId` is given), newest first, with matching stats. */
  async listAllSessions(
    projectRoot: string,
    query: SessionQuery,
    agentId?: string,
  ): Promise<{ sessions: AgentSessionListItem[]; nextCursor: string | null; stats: SessionStats }> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      await this.expireApprovals();
      const since = new Date(this.now().getTime() - RECENT_WINDOW_MS).toISOString();
      return {
        ...await this.store.listSessions(this.owner(), projectKey, agentId, query),
        stats: await this.store.sessionStats(this.owner(), projectKey, agentId, since, query.includeEval),
      };
    });
  }

  async listSpans(projectRoot: string, sessionId: string): Promise<AgentSpan[]> {
    await this.sessionInProject(projectRoot, sessionId);
    return await this.store.listSpansForSession(this.owner(), sessionId);
  }

  /** OTLP/JSON for every turn of a session (what "Export session traces" downloads). */
  async exportSessionOtlp(projectRoot: string, sessionId: string): Promise<Record<string, unknown>> {
    const session = await this.sessionInProject(projectRoot, sessionId);
    const spans = await this.store.listSpansForSession(this.owner(), sessionId);
    return exportTurnsToOtlp(
      (await this.store.listTurns(this.owner(), sessionId)).map((turn) => ({ turn, spans: spans.filter((span) => span.turnId === turn.id) })),
      { serviceName: "stageflow-agent-runtime", agentId: session.agentId },
    );
  }

  /** OTLP/JSON for one finished turn, for live export to a collector. */
  async exportTurnOtlp(projectRoot: string, turnId: string): Promise<Record<string, unknown>> {
    const turn = await this.store.getTurn(this.owner(), turnId);
    if (!turn) throw new AgentError("agent.session_not_found");
    const session = await this.sessionInProject(projectRoot, turn.sessionId);
    const spans = (await this.store.listSpansForSession(this.owner(), session.id)).filter((span) => span.turnId === turnId);
    return exportTurnsToOtlp([{ turn, spans }], { serviceName: "stageflow-agent-runtime", agentId: session.agentId });
  }

  /* ---------- turns ---------- */

  /**
   * Start a turn on a session's pinned revision: records the user message and
   * marks the session running. The live agent state (enabled, not archived)
   * gates new turns; the pinned revision supplies the configuration.
   */
  async beginTurn(
    projectRoot: string,
    sessionId: string,
    input: { text: string; author?: string | null; resumeTurnId?: string; allowCarriedHistory?: boolean },
  ): Promise<ActiveTurn> {
    return this.agentAwait(() =>
      this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const session = await this.sessionInProject(projectRoot, sessionId);
      const { revision: live } = await this.currentRevision(projectRoot, session.agentId);
      if (!live.definition.enabled && !isEvalSession(session)) throw new AgentError("agent.disabled");
      if (session.status === "running" || session.status === "waiting") throw new AgentError("agent.session_busy");
      const definition = await this.effectiveDefinition(projectRoot, session);
      const staleIssues = stageflowStaleIssues(definition);
      if (staleIssues.length > 0) {
        const now = this.iso();
        await this.store.updateSession(this.owner(), sessionId, { status: "closed" }, now);
        throw new AgentError("agent.stale_stageflow_tools", staleIssues[0]!.message, staleIssues);
      }
      await this.assertWithinLimits(definition, session);
      const now = this.iso();
      const started = await this.store.startTurn(this.owner(), {
        sessionId,
        now,
        ...(input.resumeTurnId ? { resumeTurnId: input.resumeTurnId } : {}),
        text: input.text,
        author: input.author ?? null,
        messageId: id("msg"),
        turnId: id("turn"),
        traceId: randomBytes(16).toString("hex"),
        revision: session.revision,
        allowCarriedHistory: input.allowCarriedHistory !== false,
        carryLimit: ROLLOVER_CARRIED_MESSAGES,
        title: session.title ? null : titleFrom(input.text),
      });
      return { ...started, definition };
      }),
    );
  }

  /**
   * Spend on this session and the sessions it rolled from, inside the window.
   * Always-on agents use the last 24 hours. The walk stops at 1000 sessions.
   */
  private async threadSpend(session: AgentSession, since: number): Promise<number> {
    let spent = 0;
    const seen = new Set<string>();
    let cursor: { id: string; rolledFromSessionId?: string } | undefined = session;
    for (let depth = 0; cursor !== undefined && depth < 1000; depth += 1) {
      if (seen.has(cursor.id)) break;
      seen.add(cursor.id);
      const turns = await this.store.listTurns(this.owner(), cursor.id);
      spent += turns
        .filter((turn) => Date.parse(turn.startedAt) >= since)
        .reduce((sum, turn) => sum + (turn.costUsd ?? 0), 0);
      const previousId = cursor.rolledFromSessionId;
      if (previousId === undefined) break;
      cursor = await this.store.getSession(this.owner(), previousId);
    }
    return spent;
  }

  /**
   * Thread spend in the last 24 hours, across rollovers. This is what decides whether a channel thread may roll
   * onto a new session: a rollover never resets it, and it clears once the window passes.
   */
  private async threadCostBlocked(definition: AgentDefinition, session: AgentSession): Promise<boolean> {
    const { limits } = definition;
    if (limits.cost_usd === null) return false;
    return (await this.threadSpend(session, this.now().getTime() - THREAD_COST_WINDOW_MS)) >= limits.cost_usd;
  }

  /**
   * True when a new turn on this session is over its cost cap: the thread's last 24 hours, or (for agents that are
   * not always-on) everything this one session has spent.
   */
  private async costBlocked(definition: AgentDefinition, session: AgentSession): Promise<boolean> {
    const { limits } = definition;
    if (limits.cost_usd === null) return false;
    if (await this.threadCostBlocked(definition, session)) return true;
    if (limits.always_on) return false;
    const sessionSpend = (await this.store.listTurns(this.owner(), session.id)).reduce((sum, turn) => sum + (turn.costUsd ?? 0), 0);
    return sessionSpend >= limits.cost_usd;
  }

  /** The session ran out of turns or has been idle too long (never true for always-on agents). */
  private async turnOrTimeLimit(definition: AgentDefinition, session: AgentSession): Promise<{ kind: "turns" | "minutes"; message: string } | null> {
    const { limits } = definition;
    if (limits.always_on) return null;
    const turns = await this.store.listTurns(this.owner(), session.id);
    if (turns.length >= limits.max_turns) {
      return { kind: "turns", message: `This session reached its limit of ${limits.max_turns} turns.` };
    }
    if (turns.some((turn) => turn.status === "running" || turn.status === "waiting")) return null;
    const lastActivityAt =
      turns.length === 0
        ? session.createdAt
        : (turns[turns.length - 1]!.endedAt ?? turns[turns.length - 1]!.startedAt);
    const idleMinutes = (this.now().getTime() - Date.parse(lastActivityAt)) / 60_000;
    if (idleMinutes >= limits.session_minutes) {
      return { kind: "minutes", message: `This session closed after ${limits.session_minutes} idle minutes.` };
    }
    return null;
  }

  /**
   * Why a new turn on this session would be refused, or null while it is still inside its limits.
   * Cost is checked first so the sender is told the limit that actually applies. Always-on sessions skip the idle
   * and turn caps. A channel thread rolls onto a new session at its turn or idle limit; its cost limit counts the
   * whole thread's last 24 hours, so a rollover does not reset it.
   */
  private async limitBlockReason(definition: AgentDefinition, session: AgentSession): Promise<{ kind: "turns" | "minutes" | "cost"; message: string } | null> {
    const { limits } = definition;
    if (await this.costBlocked(definition, session)) {
      const sessionSpend = (await this.store.listTurns(this.owner(), session.id)).reduce((sum, turn) => sum + (turn.costUsd ?? 0), 0);
      const today = limits.always_on || sessionSpend < (limits.cost_usd ?? 0);
      return { kind: "cost", message: `This session reached its cost limit of $${limits.cost_usd}${today ? " for today" : ""}.` };
    }
    return this.turnOrTimeLimit(definition, session);
  }

  /** Session limits (`limits` in the pinned revision) are checked before each new turn. */
  private async assertWithinLimits(definition: AgentDefinition, session: AgentSession): Promise<void> {
    const blocked = await this.limitBlockReason(definition, session);
    if (blocked) throw new AgentError("agent.limit_reached", blocked.message, [], blocked.kind);
  }

  /**
   * A turn is about to pause for a person. Returns "waiting" once it is parked, or the approval's outcome when it was
   * already decided in between (nothing to wait for), or "inactive" when the turn is no longer running.
   */
  async waitOnApproval(projectRoot: string, turnId: string, approvalId: string): Promise<"waiting" | "approved" | "denied" | "expired" | "inactive"> {
    return this.agentAwait(async () => {
      const turn = await this.store.getTurn(this.owner(), turnId);
      if (!turn) throw new AgentError("agent.session_not_found");
      await this.sessionInProject(projectRoot, turn.sessionId);
      return this.exclusive(projectRoot, async () => await this.lifecycle.wait(turnId, approvalId));
    });
  }

  /** The wait is over (decided, expired): the turn runs again. */
  async resumeTurn(projectRoot: string, turnId: string): Promise<void> {
    const turn = await this.store.getTurn(this.owner(), turnId);
    if (!turn) throw new AgentError("agent.session_not_found");
    await this.sessionInProject(projectRoot, turn.sessionId);
    await this.exclusive(projectRoot, async () => {
      await this.lifecycle.resume(turnId);
    });
  }

  /** A stopped turn leaves its ask-first approval behind; close it so it cannot be approved later. */
  async closeApproval(projectRoot: string, approvalId: string): Promise<void> {
    return this.agentAwait(() =>
      this.exclusive(projectRoot, async () => {
        const approval = await this.store.getApproval(this.owner(), approvalId);
        if (!approval) return;
        await this.sessionInProject(projectRoot, approval.sessionId);
        await this.lifecycle.closeApproval(approvalId);
        const session = await this.store.getSession(this.owner(), approval.sessionId);
        if (session?.status === "waiting") await this.store.updateSession(this.owner(), session.id, { status: "open" }, this.iso());
      }),
    );
  }

  /**
   * End a turn. Guarded: a turn that is already over is left as it is (the session detail is returned unchanged), so a
   * late failure handler cannot rewrite a finished outcome.
   */
  async completeTurn(
    projectRoot: string,
    turnId: string,
    input: {
      status: FinishInput["status"];
      assistantText?: string;
      assistantParts?: UiPart[];
      errorCode?: string | null;
      /** Why the turn failed, kept on the turn beside its code (cut to 1,000 characters). */
      errorMessage?: string | null;
      usage?: { inputTokens?: number; outputTokens?: number };
      costUsd?: number | null;
      evalScores?: Array<{ metric: string; score: number }>;
      sessionStatus?: SessionStatus;
    },
  ): Promise<AgentSessionDetail> {
    return this.agentAwait(async () => {
      const turn = await this.store.getTurn(this.owner(), turnId);
      if (!turn) throw new AgentError("agent.session_not_found");
      const session = await this.sessionInProject(projectRoot, turn.sessionId);
      await this.exclusive(projectRoot, async () => {
        await this.lifecycle.finish(turnId, {
          status: input.status,
          errorCode: input.errorCode ?? null,
          ...(input.errorMessage ? { errorMessage: input.errorMessage.slice(0, 1000) } : {}),
          ...((input.assistantText && input.assistantText.length > 0) || (input.assistantParts?.length ?? 0) > 0
            ? {
                assistant: {
                  id: id("msg"),
                  author: session.agentId,
                  text: input.assistantText ?? "",
                  ...(input.assistantParts && input.assistantParts.length > 0 ? { parts: input.assistantParts } : {}),
                },
              }
            : {}),
          ...(input.usage ? { usage: input.usage } : {}),
          ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
          ...(input.evalScores ? { evalScores: input.evalScores } : {}),
          ...(input.sessionStatus ? { sessionStatus: input.sessionStatus } : {}),
        });
      });
      return this.getSession(projectRoot, session.id);
    });
  }

  async recordSpan(projectRoot: string, span: AgentSpan): Promise<void> {
    const turn = await this.store.getTurn(this.owner(), span.turnId);
    if (!turn) throw new AgentError("agent.session_not_found");
    await this.sessionInProject(projectRoot, turn.sessionId);
    await this.store.insertSpan(this.owner(), span);
  }

  /** Called at host start: turns that were running when the host stopped can't resume. */
  private interrupted: string[] = [];

  async recoverInterruptedTurns(): Promise<number> {
    const ids = await this.store.interruptedTurnIds(this.owner());
    const resumable: string[] = [];
    let failed = 0;
    for (const turnId of ids) {
      const turn = await this.store.getTurn(this.owner(), turnId);
      const session = turn ? await this.store.getSession(this.owner(), turn.sessionId) : undefined;
      if (session?.source === "imessage" && session.sourceRef && session.threadKey) {
        await this.store.updateSession(this.owner(), session.id, { status: "open" }, this.iso());
        resumable.push(turnId);
        continue;
      }
      if (await this.lifecycle.finish(turnId, { status: "failed", errorCode: "agent.host_restarted" })) failed += 1;
    }
    this.interrupted = resumable;
    return failed;
  }

  /**
   * Turns a restart cut off on an always-on agent, on a channel where a reply goes back to the sender's own handle
   * (iMessage). Each is retried once; the person's message is not asked again.
   */
  async resumableTurns(projectRoot: string): Promise<Array<{ agentId: string; sessionId: string; turnId: string; text: string; from: string; connectionId: string; provider: string; threadId: string }>> {
    const resumable = [];
    for (const turnId of this.interrupted.splice(0)) {
      const turn = await this.store.getTurn(this.owner(), turnId);
      if (!turn) continue;
      const session = await this.store.getSession(this.owner(), turn.sessionId);
      if (!session || session.source !== "imessage" || !session.sourceRef || !session.threadKey) continue;
      const definition = await this.definitionAt(projectRoot, session.agentId, session.revision).catch(() => undefined);
      if (!definition?.limits.always_on || !definition.enabled) continue;
      const stale = stageflowStaleIssues(definition);
      if (stale.length > 0) {
        await this.lifecycle.finish(turnId, {
          status: "failed",
          errorCode: "agent.stale_stageflow_tools",
          sessionStatus: "closed",
        });
        continue;
      }
      const messages = (await this.store.listMessages(this.owner(), session.id)).filter((m) => m.turnId === turnId);
      const user = messages.find((m) => m.role === "user");
      if (!user || messages.some((m) => m.role === "assistant")) continue;
      const [, connectionId = "", threadId = ""] = session.threadKey.split("\0");
      resumable.push({ agentId: session.agentId, sessionId: session.id, turnId, text: user.text, from: session.sourceRef, connectionId, provider: session.source, threadId });
    }
    return resumable;
  }

  /* ---------- channel deliveries ---------- */

  /** Sends a restart cut off may or may not have arrived; they wait for a person. */
  async settleInterruptedDeliveries(): Promise<string[]> {
    const ids = await this.store.settleInterruptedDeliveries(this.owner(), this.iso());
    await this.lifecycle.replyUnconfirmed(ids);
    return ids;
  }

  /** A reply that did not get through makes its turn a failure; one that finally does puts it right. */
  async setReplyDelivered(turnId: string, delivered: boolean): Promise<void> {
    await this.lifecycle.replyDelivery(turnId, delivered);
  }

  async latestUndelivered(projectRoot: string, agentId: string): Promise<AgentDelivery | undefined> {
    return await this.store.latestUndelivered(this.owner(), agentId, agentProjectKey(projectRoot));
  }

  /* ---------- approvals ---------- */

  private async expireApprovals(): Promise<void> {
    await this.lifecycle.expireDue();
  }

  async requestApproval(
    projectRoot: string,
    sessionId: string,
    /** `askFirst`: the tool's MCP server has it set to Ask, whatever the agent's `ask_first` says. */
    input: { tool: string; payload: Record<string, unknown>; turnId?: string | null; askFirst?: boolean },
  ): Promise<AgentApproval> {
    return this.agentAwait(() =>
      this.exclusive(projectRoot, async () => {
        await this.sync(projectRoot);
        await this.expireApprovals();
        const session = await this.sessionInProject(projectRoot, sessionId);
        const { revision: live } = await this.currentRevision(projectRoot, session.agentId);
        if (!live.definition.enabled && !isEvalSession(session)) throw new AgentError("agent.disabled");
        const definition = await this.effectiveDefinition(projectRoot, session);
        if (!isToolGranted(definition, input.tool)) throw new AgentError("agent.tool_not_granted");
        if (!input.askFirst && !requiresAskFirst(definition, input.tool, projectRoot)) throw new AgentError("agent.approval_not_required");
        const payloadHash = hashApprovalPayload(input.tool, input.payload);
        // An Ask tool is put to a person every call.
        if (!input.askFirst && (await this.store.hasExecutedPayload(this.owner(), sessionId, payloadHash))) {
          const prior = await this.store.findApprovalByPayload(this.owner(), sessionId, payloadHash);
          if (prior) return prior;
        }
        const existing = await this.store.getPendingApproval(this.owner(), sessionId);
        if (existing) {
          // One pending approval per session, and it only stands for the exact call it was raised for.
          if (existing.tool !== input.tool || existing.payloadHash !== payloadHash) throw new AgentError("agent.session_busy", "Another approval is already pending on this session");
          return existing;
        }
        const now = this.now();
        const approval: AgentApproval = {
          id: id("appr"),
          sessionId,
          turnId: input.turnId ?? null,
          tool: input.tool,
          payload: input.payload,
          payloadHash,
          status: "pending",
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + definition.approvals.timeout_minutes * 60_000).toISOString(),
          decidedAt: null,
          actor: null,
        };
        await this.store.recordApprovalWait(this.owner(), approval);
        return approval;
      }),
    );
  }

  async decideApproval(
    projectRoot: string,
    sessionId: string,
    decision: "approve" | "deny",
    actor: ApprovalActor,
  ): Promise<AgentApproval> {
    return this.agentAwait(() =>
      this.exclusive(projectRoot, async () => {
        await this.sync(projectRoot);
        const session = await this.sessionInProject(projectRoot, sessionId);
        if (isEvalSession(session)) throw new AgentError("agent.session_eval_readonly", "Eval sessions are read only");
        const definition = await this.effectiveDefinition(projectRoot, session);
        if (!canApprove(definition, actor)) throw new AgentError("agent.approval_forbidden");
        const pending = await this.store.getPendingApproval(this.owner(), sessionId);
        if (!pending) throw new AgentError("agent.approval_not_pending");
        if (Date.parse(pending.expiresAt) <= this.now().getTime()) {
          await this.expireApprovals();
          throw new AgentError("agent.approval_expired");
        }
        if (decision === "approve") {
          // Disable while waiting refuses the action (R9); denial is always allowed.
          const { revision: live } = await this.currentRevision(projectRoot, session.agentId);
          if (!live.definition.enabled) throw new AgentError("agent.disabled");
          // The action then runs in the turn's own context, which may allow more than the approver.
          if (!callerMay("manage") && approvalNeedsManage(pending.tool, pending.payload, await this.holdsManageTools(projectRoot, definition))) {
            throw new AgentError("agent.insufficient_scope", "insufficient_scope: approving this action needs the manage scope");
          }
        }
        const decided = await this.lifecycle.decide(pending, decision, actor);
        if (decided === "stale") throw new AgentError("agent.approval_not_pending");
        return decided.approval;
      }),
    );
  }

  async pendingApprovals(projectRoot: string, options: { includeEval?: boolean } = {}): Promise<Array<AgentApproval & { agentId: string }>> {
    return this.agentAwait(async () => {
      await this.expireApprovals();
      return await this.store.listPendingApprovals(this.owner(), agentProjectKey(projectRoot), options.includeEval);
    });
  }

  /* ---------- communications ---------- */

  async prepareInbound(projectRoot: string, message: AgentInboundMessage): Promise<{ agentId: string; sessionId?: string }> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const { projectKey, target } = await this.boundInbound(projectRoot, message);
      const threadKey = sessionThreadKey(message);
      if (threadKey === undefined) throw new AgentError("agent.sender_not_allowed");
      const existing = await this.store.findSessionByThread(this.owner(), projectKey, target.agentId, threadKey) ?? await this.sessionKeyedByThreadOnly(projectKey, target.agentId, message, threadKey);
      if (existing && isEvalSession(existing)) throw new AgentError("agent.session_not_found");
      return { agentId: target.agentId, ...(existing ? { sessionId: existing.id } : {}) };
    });
  }

  /** Hard errors for memories the agent attaches that its owner does not have. */
  private memoryIssues(ids: readonly string[] | undefined) {
    return agentMemoryIssues(ids, this.owner(), this.memories);
  }

  private owner(): OwnerScope {
    try {
      return getRequestOwner();
    } catch (err) {
      if (err instanceof OwnerScopeError && err.code === "OWNER_SCOPE_MISSING") return this.boundOwner;
      throw err;
    }
  }

  private claimInbound(projectKey: string, message: AgentInboundMessage, receivedAt: string): Promise<InboundClaim> {
    return this.inboundEvents.claim(this.owner(), {
      source: `agent:${projectKey}`,
      dedupeKey: inboundDedupeKey(message),
      receivedAt,
      // The project lock is held, so an in-progress row has no live owner.
      staleAfterMs: 0,
    });
  }

  private async releaseInbound(owner: OwnerScope, eventId: string, err: unknown): Promise<void> {
    const error_code = err instanceof AgentError ? err.code : "agent.receive_failed";
    await this.inboundEvents.complete(owner, eventId, { fired: false, error_code });
  }

  async noteInbound(projectRoot: string, message: AgentInboundMessage): Promise<{ duplicate: boolean }> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const owner = this.owner();
      const claim = await this.claimInbound(projectKey, message, this.iso());
      if (claim.status === "fresh") {
        await this.inboundEvents.complete(owner, claim.eventId, { fired: false });
        return { duplicate: false };
      }
      return { duplicate: true };
    });
  }

  async receive(
    projectRoot: string,
    message: AgentInboundMessage,
    identity?: { boundAccountId?: string; sessionBoundAccountId?: string },
  ): Promise<{ agentId: string; sessionId: string; duplicate: boolean }> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const { projectKey, target } = await this.boundInbound(projectRoot, message);
      const threadKey = sessionThreadKey(message);
      // A conversation that belongs to one person cannot be continued by a message with no sender.
      if (threadKey === undefined) throw new AgentError("agent.sender_not_allowed");
      const now = this.iso();
      const existing = await this.store.findSessionByThread(this.owner(), projectKey, target.agentId, threadKey) ?? await this.sessionKeyedByThreadOnly(projectKey, target.agentId, message, threadKey);
      // Channel threads never continue an eval session, and this path never opens one.
      if (existing && isEvalSession(existing)) throw new AgentError("agent.session_not_found");
      const owner = this.owner();
      const claim = await this.claimInbound(projectKey, message, now);
      if (claim.status !== "fresh") {
        if (!existing) throw new AgentError("agent.session_not_found");
        return { agentId: target.agentId, sessionId: existing.id, duplicate: true };
      }
      try {
        const definition = existing ? await this.effectiveDefinition(projectRoot, existing) : null;
        const stalePinned = Boolean(definition && stageflowStaleIssues(definition).length > 0);
        // Roll onto a new session at a turn or idle limit, unless the thread is over its cost cap for the last 24 hours.
        const accountRemapped = Boolean(
          existing &&
            identity?.boundAccountId &&
            identity.sessionBoundAccountId &&
            identity.boundAccountId !== identity.sessionBoundAccountId,
        );
        const rollOver = Boolean(
          stalePinned ||
            accountRemapped ||
            (existing &&
              definition &&
              !(await this.threadCostBlocked(definition, existing)) &&
              (await this.turnOrTimeLimit(definition, existing)) !== null),
        );
        if (existing && !rollOver) {
          await this.inboundEvents.complete(owner, claim.eventId, { sessionId: existing.id });
          return { agentId: target.agentId, sessionId: existing.id, duplicate: false };
        }
        const opening = await this.entryRevisionOf(projectRoot, target, "channel");
        // boundInbound checked the current revision; a pinned revision brings its own tools to this channel.
        if (opening !== target && openChannelIssues(withCurrentAccess(opening.definition, target.definition)).length > 0) {
          throw new AgentError("agent.channel_open_with_tools");
        }
        const session: AgentSession = {
          id: id("ses"),
          agentId: target.agentId,
          revision: opening.revision,
          currentRevisionAtOpen: target.revision,
          backend: opening.definition.model.backend,
          status: "open",
          source: message.provider,
          sourceRef: message.from ?? null,
          threadKey,
          ...(existing && !accountRemapped ? { rolledFromSessionId: existing.id } : {}),
          title: null,
          createdAt: now,
          updatedAt: now,
        };
        // The thread index allows one session. A session past its turns or minutes gives the key up.
        await this.store.adoptThreadSession(this.owner(), projectKey, existing ? existing.id : null, session, now);
        await this.inboundEvents.complete(owner, claim.eventId, { sessionId: session.id });
        return { agentId: target.agentId, sessionId: session.id, duplicate: false };
      } catch (err) {
        await this.releaseInbound(owner, claim.eventId, err);
        throw err;
      }
    });
  }

  private async boundInbound(projectRoot: string, message: AgentInboundMessage) {
    const projectKey = agentProjectKey(projectRoot);
    const rows = (await this.store.listDefinitions(this.owner(), projectKey)).filter((row) => !row.archived && row.currentRevision > 0);
    const revisions = [];
    for (const row of rows) {
      const revision = await this.store.getRevision(this.owner(), projectKey, row.agentId, row.currentRevision);
      if (revision) revisions.push(revision);
    }
    const bound = revisions.filter((revision) => revision.definition.channel?.connection_id === message.connectionId);
    const target = bound.find((revision) => revision.definition.enabled) ?? bound[0];
    if (!target) throw new AgentError("agent.unbound");
    if (!target.definition.enabled) throw new AgentError("agent.disabled");
    if (openChannelIssues(target.definition).length > 0) throw new AgentError("agent.channel_open_with_tools");
    if (!senderAllowed(target.definition.channel?.allow_from ?? [], message.from, message.fromUsername)) throw new AgentError("agent.sender_not_allowed");
    return { projectKey, target };
  }

  /**
   * A session opened before keys carried the sender is keyed by its thread alone. The person who started it
   * carries on in it; anyone else in that thread gets a session of their own.
   */
  private async sessionKeyedByThreadOnly(projectKey: string, agentId: string, message: AgentInboundMessage, threadKey: string): Promise<AgentSession | undefined> {
    const older = agentThreadKey(message);
    if (older === threadKey || !message.from) return undefined;
    const session = await this.store.findSessionByThread(this.owner(), projectKey, agentId, older);
    if (!session?.sourceRef) return undefined;
    const started = normalizeSender(session.sourceRef);
    const same = started === normalizeSender(message.from);
    return same ? session : undefined;
  }

  /**
   * At-most-once outbound send keyed by operation. A send whose outcome is
   * unknown (crash between submit and record) is never retried automatically.
   */
  async sendOutbound(
    projectRoot: string,
    sessionId: string,
    operationKey: string,
    submit: () => Promise<void>,
  ): Promise<{ state: "submitted"; resent: boolean }> {
    await this.sessionInProject(projectRoot, sessionId);
    const claim = await this.store.claimOutbound(this.owner(), sessionId, operationKey, this.iso());
    if (claim === "submitted") return { state: "submitted", resent: false };
    if (claim === "unknown") throw new AgentError("agent.outbound_unknown");
    try {
      await submit();
    } catch (error) {
      // Say why (a channel error code or system message, never the message text) so a lost reply can be diagnosed.
      const why = (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : String(error));
      throw new AgentError("agent.outbound_unknown", `The reply could not be sent: ${String(why)}`);
    }
    await this.store.setOutboundState(this.owner(), sessionId, operationKey, "submitted", this.iso());
    return { state: "submitted", resent: true };
  }

  /* ---------- schedules ---------- */

  async scheduledAgents(projectRoot: string): Promise<Array<{ agentId: string; schedule: NonNullable<AgentDefinition["schedule"]> }>> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const rows: Array<{ agentId: string; schedule: NonNullable<AgentDefinition["schedule"]> }> = [];
      for (const row of await this.store.listDefinitions(this.owner(), projectKey)) {
        if (row.archived || row.currentRevision === 0) continue;
        const definition = (await this.store.getRevision(this.owner(), projectKey, row.agentId, row.currentRevision))?.definition;
        if (definition?.enabled && definition.schedule) rows.push({ agentId: row.agentId, schedule: definition.schedule });
      }
      return rows;
    });
  }
}

const BARE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBareToolName(name: string): boolean {
  return BARE_TOOL_NAME.test(name);
}

async function currentFunctionToolNames(projectRoot: string, definition: AgentDefinition): Promise<Set<string>> {
  const names = new Set<string>();
  for (const attachment of definition.tools.functions ?? []) {
    const file = await readFunctionFile(projectRoot, attachment.id);
    if (!file.missing && file.parsed.ok && file.parsed.value.tool_name) names.add(file.parsed.value.tool_name);
  }
  return names;
}

async function citedReadOnlyToolNames(projectRoot: string, raw: unknown): Promise<string[]> {
  const names: string[] = [];
  collectReadOnlyTools(raw, names);
  for (const file of await evalDefinitionFiles(projectRoot)) {
    try {
      collectReadOnlyTools(parseYaml(await readFile(file, "utf8")), names);
    } catch {
      continue;
    }
  }
  return names;
}

function collectReadOnlyTools(value: unknown, names: string[]): void {
  if (!isPlainRecord(value) || !isPlainRecord(value.conversation) || !Array.isArray(value.conversation.read_only_tools)) return;
  for (const name of value.conversation.read_only_tools) if (typeof name === "string") names.push(name);
}

async function evalDefinitionFiles(projectRoot: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of [projectRoot, path.join(projectRoot, "evals")]) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.endsWith(".eval.yaml") || name.endsWith(".eval.yml")) found.push(path.join(dir, name));
    }
  }
  return found;
}

/** The tool is part of it, so that a decision on one tool never stands for another with the same arguments. */
export function hashApprovalPayload(tool: string, payload: Record<string, unknown>): string {
  return sha256(stableJson({ tool, payload }));
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}

/** The entry point that opened a session: its block may pin the revision new sessions take. */
export type AgentEntry = "schedule" | "web_chat" | "channel" | "none";

/** Schedule and web chat sessions are known by their source; channel sessions are opened by `receive`. */
export function entryOfSource(source: string): AgentEntry {
  if (source === "schedule") return "schedule";
  if (source === "web" || source === "web_public" || source === "web_consumer") return "web_chat";
  return "none";
}

/** What an entry block names: a revision number, a channel, or nothing (the current revision). */
export function entryRevisionRef(
  definition: AgentDefinition,
  entry: AgentEntry,
): { revision: number } | { channel: string } | undefined {
  const block = entry === "schedule" ? definition.schedule : entry === "web_chat" ? definition.web_chat : entry === "channel" ? definition.channel : undefined;
  if (!block) return undefined;
  if (block.revision !== undefined) return { revision: block.revision };
  if (block.channel !== undefined && block.channel !== LATEST_CHANNEL) return { channel: block.channel };
  return undefined;
}

/** True when an entry point opened this session on a revision other than the agent's current one. */
export function isPinnedSession(session: Pick<AgentSession, "revision" | "currentRevisionAtOpen">): boolean {
  return session.currentRevisionAtOpen !== undefined && session.currentRevisionAtOpen !== session.revision;
}

/** A pinned revision's definition with the current revision's access settings: web chat and channel. */
export function withCurrentAccess(pinned: AgentDefinition, current: AgentDefinition): AgentDefinition {
  const { channel: _pinnedChannel, ...rest } = pinned;
  return { ...rest, web_chat: current.web_chat, ...(current.channel ? { channel: current.channel } : {}) };
}

/**
 * Whether an open authenticated conversation may still receive replies: the agent's current revision is the
 * one the session opened under, and its entry point still opens on the session's revision.
 */
export function consumerSessionCurrent(
  session: Pick<AgentSession, "revision" | "currentRevisionAtOpen">,
  liveRevision: number,
  entryRevision: number,
): boolean {
  return liveRevision === (session.currentRevisionAtOpen ?? session.revision) && entryRevision === session.revision;
}
