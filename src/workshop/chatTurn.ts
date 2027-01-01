import type { DraftPackage } from "../config/draftPackage.js";
import {
  createWorkshopDraftContext,
  isWorkshopDraftContext,
  readDraftFromContext,
  withDraft,
  withProjectRoot,
  WORKSHOP_AUTHOR_PROFILE_ID,
  type OperatorAgentHost,
  type OperatorAgentProposal,
  type OperatorAgentSession,
  type OperatorAgentSessionEvent,
  type ProposalArtifactDiff,
  type WorkshopDraftContext,
  type WorkshopToolActivityUpdate,
} from "../operatorAgent/index.js";
import { resolveWorkshopModel } from "./modelSettings.js";
import { ownerKeyed } from "../owner/context.js";
import type { DraftsSource } from "../drafts/drafts.js";
import { workshopAwait } from "./workshopEffect.js";
import { getWorkshopBuild, updateWorkshopBuild } from "./buildStore.js";
import {
  buildWorkshopChatPrompt,
  readWorkshopDocsReference,
  type WorkshopChatAttachment,
  type WorkshopChatContext,
} from "./chatAttachments.js";
import { transcriptMessagesForTurn } from "./workshopTranscriptTurn.js";
import {
  appendWorkshopSessionMessages,
  getWorkshopSession,
  resolveWorkshopSessionStoreRoot,
  WorkshopSessionStoreError,
} from "./sessionStore.js";
import {
  bindPinnedBuildContext,
  createWorkshopPinCoordinator,
  type WorkshopPinCoordinator,
  type WorkshopPointerChange,
} from "./workshopPin.js";

export type { WorkshopPointerChange };

type LiveTurnBinding = {
  storeRoot: string;
  drafts?: DraftsSource;
  onPointerChange?: (frame: WorkshopPointerChange) => void;
};

function markUnlinkedChatContext(
  current: unknown,
  sessionId: string,
  draft: DraftPackage,
  projectRoot?: string,
): WorkshopDraftContext {
  const base: WorkshopDraftContext = isWorkshopDraftContext(current)
    ? { ...current, draft }
    : { draft };
  delete base.buildId;
  base.chatSessionId = sessionId;
  base.draft = draft;
  if (projectRoot?.trim()) {
    base.projectRoot = projectRoot.trim();
  }
  return base;
}

function bindChatProjectRoot(
  context: WorkshopDraftContext,
  projectRoot?: string,
): WorkshopDraftContext {
  const trimmed = projectRoot?.trim();
  if (!trimmed || context.projectRoot) return context;
  return withProjectRoot(context, trimmed);
}

/**
 * Accept-card / soft-undo payload for a mutation that is **already applied**
 * to the in-memory draft. `nextDraft` is current; `baseDraft` + fingerprint
 * are the undo restore target when Reject is safe. Not a gated propose→Accept
 * patch — create/edit tools mutate immediately.
 */
export type WorkshopChatProposalPayload = {
  id: string;
  summary: string;
  nextDraft: DraftPackage;
  baseDraft: DraftPackage;
  baseFingerprint: string;
  artifacts: ProposalArtifactDiff[];
  affectedStageIds: string[];
};

export type WorkshopChatWireEvent =
  | { type: "message"; role: "assistant" | "user" | "system"; text: string }
  /** Mutation receipt for Accept/Reject UX (draft already mutated). */
  | {
      type: "proposal";
      proposal: WorkshopChatProposalPayload;
    }
  | { type: "tool_result"; name: string; result: unknown }
  | { type: "validation"; result: unknown }
  | { type: "error"; message: string };

/**
 * Chat requires an existing Workshop session id (created via New /
 * POST /api/workshop/sessions). Unknown ids return workshop_session_not_found
 * — no create-on-missing.
 */
export type WorkshopChatTurnInput = {
  sessionId: string;
  draft: DraftPackage;
  message: string;
  autoApply?: boolean;
  attachments?: WorkshopChatAttachment[];
  context?: WorkshopChatContext;
  /** Session model override from Workshop chrome. */
  model?: string | null;
  /** Settings default from factory settings /api/settings. */
  settingsDefault?: string | null;
  /** Operator host for this turn; must match `registry.host`. */
  host: OperatorAgentHost;
  /** Live host-session map for this Host or test case. */
  registry: WorkshopChatSessionRegistry;
  /** Session store root; defaults to `$STAGEFLOW_HOME`. */
  storeRoot?: string;
  /** Where sessions and builds are kept. Default: the files under `storeRoot`. */
  drafts?: DraftsSource;
  /**
   * Mid-turn assistant text callback. Invoked as model deltas arrive (before
   * the turn promise resolves). HTTP uses this to flush NDJSON `delta` frames.
   */
  onDelta?: (text: string) => void;
  /** Mid-turn tool status. HTTP flushes this as an NDJSON activity frame. */
  onActivity?: (update: WorkshopToolActivityUpdate) => void;
  /** Fired when this turn changes the session pointer. */
  onPointerChange?: (frame: WorkshopPointerChange) => void;
  /** Writable catalog root (absolute path) for agent save; host-resolved. */
  projectRoot?: string;
};

export type WorkshopChatTurnResult = {
  sessionId: string;
  events: WorkshopChatWireEvent[];
  /** Draft left on the host after this turn. Pinned turns use the build, not the posted body. */
  draft: DraftPackage;
  /**
   * Latest undoable mutation card (already applied), or null after
   * Accept/undo. Name is historical — not a pending gated apply.
   */
  pending: WorkshopChatProposalPayload | null;
  autoApply: boolean;
  model: string;
  /** Build this turn edited. Null when the chat stayed unlinked. */
  buildId: string | null;
};

export type WorkshopChatStreamFrame =
  | { type: "delta"; text: string }
  | ({ type: "activity" } & WorkshopToolActivityUpdate)
  | { type: "pointer-change"; buildId: string; draft: DraftPackage }
  | { type: "event"; event: WorkshopChatWireEvent }
  | {
      type: "done";
      sessionId: string;
      events: WorkshopChatWireEvent[];
      draft: DraftPackage;
      pending: WorkshopChatProposalPayload | null;
      autoApply: boolean;
      model: string;
      buildId: string | null;
    };

export type WorkshopLiveSessionHandle = {
  sessionId: string;
  agentSession: OperatorAgentSession;
};

/**
 * In-memory map of Workshop session id → open OperatorAgentSession.
 * Survives across chat turns until process restart (disk transcript remains).
 */
const TURN_IN_FLIGHT_UNDO_NOTICE =
  "Cannot undo while a chat turn is in progress.";

export class WorkshopChatSessionRegistry {
  private readonly sessions = new Map<string, WorkshopLiveSessionHandle>();
  private readonly turnsInFlight = new Set<string>();
  private readonly turnChains = new Map<string, Promise<void>>();
  private readonly pins = new Map<string, string | null>();
  private readonly liveTurns = new Map<string, LiveTurnBinding>();

  constructor(
    readonly host: OperatorAgentHost,
    readonly pin: WorkshopPinCoordinator = createWorkshopPinCoordinator(),
  ) {}

  runExclusive<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.turnChains.get(ownerKeyed(sessionId)) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.turnChains.set(
      ownerKeyed(sessionId),
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return workshopAwait(() => run);
  }

  bindTurn(
    sessionId: string,
    binding: LiveTurnBinding,
    pinnedBuildId: string | null,
  ): void {
    this.liveTurns.set(ownerKeyed(sessionId), binding);
    this.pins.set(ownerKeyed(sessionId), pinnedBuildId);
    this.pin.registerLiveWorkshopSession(sessionId, {
      storeRoot: binding.storeRoot,
      ...(binding.drafts !== undefined ? { drafts: binding.drafts } : {}),
      registry: this,
    });
  }

  getLiveTurn(sessionId: string): LiveTurnBinding | undefined {
    return this.liveTurns.get(ownerKeyed(sessionId));
  }

  getPinnedBuildId(sessionId: string): string | null {
    return this.pins.get(ownerKeyed(sessionId)) ?? null;
  }

  setPinnedBuildId(sessionId: string, buildId: string | null): void {
    this.pins.set(ownerKeyed(sessionId), buildId);
  }

  clearLive(sessionId: string): void {
    this.liveTurns.delete(ownerKeyed(sessionId));
    this.pin.unregisterLiveWorkshopSession(sessionId);
  }

  has(sessionId: string): boolean {
    return this.sessions.has(ownerKeyed(sessionId));
  }

  get(sessionId: string): OperatorAgentSession | undefined {
    return this.sessions.get(ownerKeyed(sessionId))?.agentSession;
  }

  /** Workshop Author turns running now; the Host reports it so a hosted VM is not put to sleep mid-turn. */
  turnsInFlightCount(): number {
    return this.turnsInFlight.size;
  }

  isTurnInFlight(sessionId: string): boolean {
    return this.turnsInFlight.has(ownerKeyed(sessionId));
  }

  beginTurn(sessionId: string): void {
    this.turnsInFlight.add(ownerKeyed(sessionId));
  }

  endTurn(sessionId: string): void {
    this.turnsInFlight.delete(ownerKeyed(sessionId));
  }

  /**
   * Interrupt the open host session's in-flight prompt.
   * Returns false when this session has no turn running.
   */
  abortTurn(sessionId: string): Promise<boolean> {
    return workshopAwait(() => this.abortTurnWork(sessionId));
  }

  private async abortTurnWork(sessionId: string): Promise<boolean> {
    if (!this.turnsInFlight.has(ownerKeyed(sessionId))) return false;
    const session = this.sessions.get(ownerKeyed(sessionId))?.agentSession;
    if (!session) return false;
    await session.abort();
    return true;
  }

  /**
   * Reuse the open host session when present; otherwise open a new one.
   * Rebinds the draft argument. Pinned turns pass the stored build draft.
   * Returns whether this call created a new host session (restart / first open).
   */
  getOrOpen(
    sessionId: string,
    draft: DraftPackage,
  ): { session: OperatorAgentSession; created: boolean } {
    const existing = this.sessions.get(ownerKeyed(sessionId));
    if (existing) {
      existing.agentSession.setContext(
        withDraft(existing.agentSession.getContext(), draft),
      );
      return { session: existing.agentSession, created: false };
    }
    const agentSession = this.host.openSession({
      profileId: WORKSHOP_AUTHOR_PROFILE_ID,
      context: createWorkshopDraftContext(draft),
    });
    this.sessions.set(ownerKeyed(sessionId), { sessionId, agentSession });
    return { session: agentSession, created: true };
  }

  close(sessionId: string): void {
    const handle = this.sessions.get(ownerKeyed(sessionId));
    if (!handle) return;
    handle.agentSession.close();
    this.sessions.delete(ownerKeyed(sessionId));
    this.turnsInFlight.delete(ownerKeyed(sessionId));
  }

  clear(): void {
    for (const handle of this.sessions.values()) {
      handle.agentSession.close();
    }
    this.sessions.clear();
    this.turnsInFlight.clear();
    this.turnChains.clear();
    this.pins.clear();
    this.liveTurns.clear();
  }
}

export function createWorkshopChatSessionRegistry(
  host: OperatorAgentHost,
  pin?: WorkshopPinCoordinator,
): WorkshopChatSessionRegistry {
  return new WorkshopChatSessionRegistry(host, pin);
}

function isDraftPackage(value: unknown): value is DraftPackage {
  return (
    value !== null &&
    typeof value === "object" &&
    "pipeline" in value &&
    typeof (value as DraftPackage).pipeline === "object" &&
    (value as DraftPackage).pipeline !== null
  );
}

function draftFromContextValue(
  value: unknown,
  fallback: DraftPackage,
): DraftPackage {
  if (isDraftPackage(value)) return value;
  if (
    value !== null &&
    typeof value === "object" &&
    "draft" in value &&
    isDraftPackage((value as { draft: unknown }).draft)
  ) {
    return (value as { draft: DraftPackage }).draft;
  }
  return fallback;
}

export function serializeWorkshopProposal(
  proposal: OperatorAgentProposal,
  fallbackDraft: DraftPackage,
): WorkshopChatProposalPayload {
  // Wire shape for Accept/Reject cards — mutation already applied on the host.
  const nextDraft = draftFromContextValue(proposal.nextContext, fallbackDraft);
  const baseDraft = draftFromContextValue(
    proposal.baseContext,
    fallbackDraft,
  );
  return {
    id: proposal.id,
    summary: proposal.summary,
    nextDraft,
    baseDraft,
    baseFingerprint:
      typeof proposal.baseFingerprint === "string" && proposal.baseFingerprint
        ? proposal.baseFingerprint
        : JSON.stringify(baseDraft),
    artifacts: Array.isArray(proposal.artifacts) ? proposal.artifacts : [],
    affectedStageIds: Array.isArray(proposal.affectedStageIds)
      ? proposal.affectedStageIds
      : [],
  };
}

export function toWorkshopChatWireEvent(
  event: OperatorAgentSessionEvent,
  fallbackDraft: DraftPackage,
): WorkshopChatWireEvent {
  if (event.type === "proposal") {
    return {
      type: "proposal",
      proposal: serializeWorkshopProposal(event.proposal, fallbackDraft),
    };
  }
  if (event.type === "message") {
    return {
      type: "message",
      role: event.role,
      text: event.text,
    };
  }
  if (event.type === "tool_result") {
    return {
      type: "tool_result",
      name: event.name,
      result: event.result,
    };
  }
  if (event.type === "validation") {
    return { type: "validation", result: event.result };
  }
  return { type: "error", message: event.message };
}

/**
 * One Workshop Author turn on a durable Operator Agent Host session.
 * Requires an existing session store record (New / POST sessions first).
 * Does not close the host session after the turn.
 * A pinned build's stored draft is the source of truth. An unlinked turn
 * still binds the client draft, and draft tools fail until a build is pinned.
 * A second turn for the same session waits until this one finishes.
 */
export function runWorkshopChatTurn(
  input: WorkshopChatTurnInput,
): Promise<WorkshopChatTurnResult> {
  return workshopAwait(() => runWorkshopChatTurnWork(input));
}

async function runWorkshopChatTurnWork(
  input: WorkshopChatTurnInput,
): Promise<WorkshopChatTurnResult> {
  const sessionId =
    typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!sessionId) {
    throw new Error("sessionId is required");
  }

  const message = input.message.trim();
  if (!message) {
    throw new Error("message is required");
  }

  const storeRoot = input.storeRoot ?? resolveWorkshopSessionStoreRoot();
  const drafts = input.drafts ?? storeRoot;
  const model = resolveWorkshopModel({
    sessionOverride: input.model,
    settingsDefault: input.settingsDefault,
  });
  const attachments = input.attachments ?? [];
  const prompt = buildWorkshopChatPrompt(
    message,
    attachments,
    input.context?.docs === true ? await readWorkshopDocsReference() : null,
  );

  const registry = input.registry;
  if (registry.host !== input.host) {
    throw new Error("host does not match workshop chat session registry");
  }

  return registry.runExclusive(sessionId, async () => {
    // Fail closed: chat never creates missing sessions (prefer New → create).
    const storeRecord = await getWorkshopSession(drafts, sessionId);
    const pinnedBuild = storeRecord.activeBuildId
      ? await getWorkshopBuild(drafts, storeRecord.activeBuildId)
      : null;
    const draftForOpen = pinnedBuild?.draft ?? input.draft;
    const { session: agentSession, created } = registry.getOrOpen(
      sessionId,
      draftForOpen,
    );
    if (pinnedBuild) {
      agentSession.setContext(
        bindChatProjectRoot(
          bindPinnedBuildContext(
            agentSession.getContext(),
            pinnedBuild,
            sessionId,
          ),
          input.projectRoot,
        ),
      );
    } else {
      agentSession.setContext(
        bindChatProjectRoot(
          markUnlinkedChatContext(
            agentSession.getContext(),
            sessionId,
            draftForOpen,
            input.projectRoot,
          ),
          input.projectRoot,
        ),
      );
    }
    registry.bindTurn(
      sessionId,
      {
        storeRoot,
        drafts,
        onPointerChange: input.onPointerChange,
      },
      pinnedBuild?.id ?? null,
    );

    registry.beginTurn(sessionId);
    let rawEvents: OperatorAgentSessionEvent[];
    let resultBuildId: string | null = null;
    try {
      // KTD7: process restart → new host session; replay disk transcript into Pi.
      if (
        created &&
        storeRecord.transcript.length > 0 &&
        typeof agentSession.prepareRestart === "function"
      ) {
        await agentSession.prepareRestart(storeRecord.transcript);
      }
      rawEvents = await agentSession.send(prompt, {
        onDelta: input.onDelta,
        onActivity: ({ args: _args, result: _result, ...update }) => {
          const buildId = registry.getPinnedBuildId(sessionId);
          input.onActivity?.({
            ...update,
            ...(buildId ? { buildId } : {}),
          });
        },
        modelId: model,
      });
    } finally {
      try {
        resultBuildId = registry.getPinnedBuildId(sessionId);
        if (resultBuildId) {
          await updateWorkshopBuild(drafts, resultBuildId, {
            draft: readDraftFromContext(agentSession.getContext()),
          });
        }
      } finally {
        registry.endTurn(sessionId);
        registry.clearLive(sessionId);
      }
    }
    const draft = readDraftFromContext(agentSession.getContext());
    const pendingRaw = agentSession.getPendingProposal();
    const events = rawEvents.map((event) =>
      toWorkshopChatWireEvent(event, draft),
    );

    await registry.pin.enqueueSessionWrite(sessionId, async () => {
      await appendWorkshopSessionMessages(
        drafts,
        sessionId,
        transcriptMessagesForTurn(message, attachments, events, {
          autoApply: input.autoApply === true,
        }),
      );
    });

    return {
      sessionId,
      events,
      draft,
      pending: pendingRaw
        ? serializeWorkshopProposal(pendingRaw, draft)
        : null,
      autoApply: input.autoApply === true,
      model,
      buildId: resultBuildId,
    };
  });
}

/** Stop the in-flight Author prompt and return the draft it left behind. */
export function stopWorkshopChatTurn(
  registry: WorkshopChatSessionRegistry,
  sessionId: string,
): Promise<{
  stopped: boolean;
  draft: DraftPackage | null;
  pending: WorkshopChatProposalPayload | null;
  buildId: string | null;
}> {
  return workshopAwait(() => stopWorkshopChatTurnWork(registry, sessionId));
}

async function stopWorkshopChatTurnWork(
  registry: WorkshopChatSessionRegistry,
  sessionId: string,
): Promise<{
  stopped: boolean;
  draft: DraftPackage | null;
  pending: WorkshopChatProposalPayload | null;
  buildId: string | null;
}> {
  const stopped = await registry.abortTurn(sessionId);
  const buildId = registry.getPinnedBuildId(sessionId);
  const session = registry.get(sessionId);
  if (!session) {
    return { stopped, draft: null, pending: null, buildId };
  }
  const draft = readDraftFromContext(session.getContext());
  const pendingRaw = session.getPendingProposal();
  return {
    stopped,
    draft,
    pending: pendingRaw
      ? serializeWorkshopProposal(pendingRaw, draft)
      : null,
    buildId,
  };
}

/** Chunk assistant text for NDJSON stream frames (fake/live coherent turns). */
export function chunkAssistantText(
  text: string,
  chunkSize = 28,
): string[] {
  if (!text) return [];
  const size = Math.max(1, chunkSize);
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

export function* iterateWorkshopChatStreamFrames(
  result: WorkshopChatTurnResult,
  options?: { chunkAssistantText?: boolean },
): Generator<WorkshopChatStreamFrame> {
  const chunkText = options?.chunkAssistantText !== false;
  for (const event of result.events) {
    if (
      chunkText &&
      event.type === "message" &&
      event.role === "assistant"
    ) {
      for (const text of chunkAssistantText(event.text)) {
        yield { type: "delta", text };
      }
    }
    yield { type: "event", event };
  }
  yield {
    type: "done",
    sessionId: result.sessionId,
    events: result.events,
    draft: result.draft,
    pending: result.pending,
    autoApply: result.autoApply,
    model: result.model,
    buildId: result.buildId,
  };
}

export type WorkshopSessionUndoInput = {
  sessionId: string;
  draft: DraftPackage;
  mutationId?: string;
  host: OperatorAgentHost;
  registry: WorkshopChatSessionRegistry;
  storeRoot?: string;
  drafts?: DraftsSource;
};

export type WorkshopSessionUndoResult =
  | {
      ok: true;
      sessionId: string;
      draft: DraftPackage;
      pending: WorkshopChatProposalPayload | null;
    }
  | {
      ok: false;
      sessionId: string;
      draft: DraftPackage;
      pending: WorkshopChatProposalPayload | null;
      reason: "none" | "id_mismatch" | "conflict";
      notice?: string;
    };

export type WorkshopSessionAcceptInput = {
  sessionId: string;
  draft: DraftPackage;
  mutationId?: string;
  host: OperatorAgentHost;
  registry: WorkshopChatSessionRegistry;
  storeRoot?: string;
  drafts?: DraftsSource;
};

export type WorkshopSessionAcceptResult =
  | {
      ok: true;
      sessionId: string;
      draft: DraftPackage;
      pending: WorkshopChatProposalPayload | null;
    }
  | {
      ok: false;
      sessionId: string;
      draft: DraftPackage;
      pending: WorkshopChatProposalPayload | null;
      reason: "none" | "id_mismatch" | "conflict";
      notice?: string;
    };

function snapshotLiveSession(
  registry: WorkshopChatSessionRegistry,
  sessionId: string,
  fallbackDraft: DraftPackage,
): {
  draft: DraftPackage;
  pending: WorkshopChatProposalPayload | null;
} {
  const session = registry.get(sessionId);
  if (!session) {
    return { draft: fallbackDraft, pending: null };
  }
  const draft = readDraftFromContext(session.getContext());
  const pendingRaw = session.getPendingProposal();
  return {
    draft,
    pending: pendingRaw
      ? serializeWorkshopProposal(pendingRaw, draft)
      : null,
  };
}

/**
 * Soft-undo a mutation on a durable Workshop host session.
 * Rebinds the client draft first (R9), then undoes when fingerprint matches.
 * Fail-closed during an in-flight chat turn: no rebind, conflict.
 */
export function undoWorkshopSessionMutation(
  input: WorkshopSessionUndoInput,
): Promise<WorkshopSessionUndoResult> {
  return workshopAwait(() => undoWorkshopSessionMutationWork(input));
}

async function undoWorkshopSessionMutationWork(
  input: WorkshopSessionUndoInput,
): Promise<WorkshopSessionUndoResult> {
  const sessionId =
    typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!sessionId) {
    throw new Error("sessionId is required");
  }

  await getWorkshopSession(input.drafts ?? input.storeRoot ?? resolveWorkshopSessionStoreRoot(), sessionId);

  const registry = input.registry;
  if (registry.host !== input.host) {
    throw new Error("host does not match workshop chat session registry");
  }

  if (registry.isTurnInFlight(sessionId)) {
    const snap = snapshotLiveSession(registry, sessionId, input.draft);
    return {
      ok: false,
      sessionId,
      draft: snap.draft,
      pending: snap.pending,
      reason: "conflict",
      notice: TURN_IN_FLIGHT_UNDO_NOTICE,
    };
  }

  const { session } = registry.getOrOpen(sessionId, input.draft);
  const undo = session.undoMutation(input.mutationId);
  const draft = readDraftFromContext(session.getContext());
  const pendingRaw = session.getPendingProposal();
  const pending = pendingRaw
    ? serializeWorkshopProposal(pendingRaw, draft)
    : null;

  if (undo.ok) {
    return { ok: true, sessionId, draft, pending };
  }
  return {
    ok: false,
    sessionId,
    draft,
    pending,
    reason: undo.reason,
    ...(undo.notice !== undefined ? { notice: undo.notice } : {}),
  };
}

/** Accept acknowledges a mutation card; draft is already applied. */
export function acceptWorkshopSessionMutation(
  input: WorkshopSessionAcceptInput,
): Promise<WorkshopSessionAcceptResult> {
  return workshopAwait(() => acceptWorkshopSessionMutationWork(input));
}

async function acceptWorkshopSessionMutationWork(
  input: WorkshopSessionAcceptInput,
): Promise<WorkshopSessionAcceptResult> {
  const sessionId =
    typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!sessionId) {
    throw new Error("sessionId is required");
  }

  await getWorkshopSession(input.drafts ?? input.storeRoot ?? resolveWorkshopSessionStoreRoot(), sessionId);

  const registry = input.registry;
  if (registry.host !== input.host) {
    throw new Error("host does not match workshop chat session registry");
  }

  if (registry.isTurnInFlight(sessionId)) {
    const snap = snapshotLiveSession(registry, sessionId, input.draft);
    return {
      ok: false,
      sessionId,
      draft: snap.draft,
      pending: snap.pending,
      reason: "conflict",
      notice: TURN_IN_FLIGHT_UNDO_NOTICE,
    };
  }

  const { session } = registry.getOrOpen(sessionId, input.draft);
  const accepted = session.acceptProposal(input.mutationId);
  const draft = readDraftFromContext(session.getContext());
  const pendingRaw = session.getPendingProposal();
  const pending = pendingRaw
    ? serializeWorkshopProposal(pendingRaw, draft)
    : null;

  if (accepted.ok) {
    return { ok: true, sessionId, draft, pending };
  }
  return {
    ok: false,
    sessionId,
    draft,
    pending,
    reason: accepted.reason,
    ...(accepted.notice !== undefined ? { notice: accepted.notice } : {}),
  };
}

export { WorkshopSessionStoreError };
