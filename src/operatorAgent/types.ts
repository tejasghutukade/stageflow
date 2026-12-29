import type { TSchema } from "typebox";
import type { MemoryStorePort } from "../memory/store.js";
import type { DraftFileHashes, DraftPackage } from "../config/draftPackage.js";
import type { ValidationResult } from "../config/validateCatalog.js";
import type {
  AcceptProposalResult,
  ProposalArtifactDiff,
  UndoMutationResult,
} from "./proposals.js";
import type { WorkshopPinCoordinator } from "../workshop/workshopPin.js";

export type OperatorAgentToolResult = {
  ok: boolean;
  content: unknown;
  error?: string;
};

export type OperatorAgentToolHandler = (
  args: Record<string, unknown>,
  ctx: OperatorAgentToolContext,
) => Promise<OperatorAgentToolResult> | OperatorAgentToolResult;

export type OperatorAgentTool = {
  name: string;
  description: string;
  parameters: TSchema;
  handler: OperatorAgentToolHandler;
};

export type CatalogWrite = <T>(projectRoot: string, run: () => Promise<T>) => Promise<T>;

export type OperatorAgentToolContext = {
  getContext(): unknown;
  setContext(next: unknown): void;
  /** Apply mutation immediately and record an undo receipt. */
  emitProposal(proposal: OperatorAgentProposal): void;
  /**
   * Set only on an eval session. Returning a result skips the tool handler.
   * Returning null lets the handler run. Absent on Workshop, author and Guide sessions.
   */
  evalGate?: {
    decide(name: string, args: Record<string, unknown>): OperatorAgentToolResult | null;
    observe(name: string, result: OperatorAgentToolResult): void;
  };
  /** Workshop live pin state for this Host; required for draft tools during a chat turn. */
  workshopPin?: WorkshopPinCoordinator;
  /** The Host's memories, which draft validation checks a pipeline's memories against. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  /** With store-backed pipelines, runs a write to that root's files and stores what it changed. */
  catalogWrite?: CatalogWrite;
};

export type OperatorAgentProposal = {
  /** Mutation id (Accept confirms; Reject / undoMutation soft-undos). */
  id: string;
  summary: string;
  /** Context after the mutation (already applied to the session). */
  nextContext: unknown;
  /** Context snapshot before the mutation (restore target for undo). */
  baseContext?: unknown;
  /** Fingerprint of the draft before apply. */
  baseFingerprint?: string;
  /** Fingerprint of the draft immediately after apply — undo requires a match. */
  appliedFingerprint?: string;
  artifacts?: ProposalArtifactDiff[];
  affectedStageIds?: string[];
};

export type OperatorAgentContextAdapter = {
  serialize(context: unknown): unknown;
  applyProposal(context: unknown, proposal: OperatorAgentProposal): unknown;
};

export type OperatorAgentProfile = {
  id: string;
  title: string;
  playbook: string;
  tools: OperatorAgentTool[];
  contextAdapter: OperatorAgentContextAdapter;
  greeting?: string;
  /** When set, the live operator session uses this instead of `playbook` (Guide HTML cards depend on sandbox reachability). */
  resolvePlaybook?: () => string;
};

export type OperatorAgentSessionEvent =
  | { type: "message"; role: "assistant" | "user" | "system"; text: string }
  | { type: "proposal"; proposal: OperatorAgentProposal }
  | { type: "tool_result"; name: string; result: OperatorAgentToolResult }
  | { type: "validation"; result: ValidationResult }
  | { type: "error"; message: string };

export type WorkshopToolActivityUpdate = {
  id: string;
  name: string;
  status: "running" | "complete" | "error";
  target?: string;
  errorMessage?: string;
  draft?: DraftPackage;
  /** Build the turn is editing. Absent when the chat is unlinked. */
  buildId?: string;
  /** Tool arguments, on `running`. */
  args?: Record<string, unknown>;
  /** Tool result `content`, on `complete`. */
  result?: unknown;
};

export type OperatorAgentSession = {
  readonly profileId: string;
  readonly profileTitle: string;
  getContext(): unknown;
  setContext(next: unknown): void;
  /** Latest undoable mutation (Accept-card payload), or null. */
  getPendingProposal(): OperatorAgentProposal | null;
  getMutation(mutationId: string): OperatorAgentProposal | null;
  /**
   * Seed backend from prior transcript after process restart (KTD7).
   * No-op for fake / models without prepareRestart.
   */
  prepareRestart?(
    transcript: readonly { role: string; text: string }[],
  ): Promise<void>;
  send(
    message: string,
    options?: {
      onDelta?: (text: string) => void;
      onActivity?: (update: WorkshopToolActivityUpdate) => void;
      modelId?: string;
    },
  ): Promise<OperatorAgentSessionEvent[]>;
  /** Interrupt the in-flight prompt. Resolves when the backend is idle. */
  abort(): Promise<void>;
  /** Confirm mutation (soft UX); draft already applied — does not re-apply. */
  acceptProposal(proposalId?: string): AcceptProposalResult;
  /** Soft-undo the mutation when the applied fingerprint still matches. */
  rejectProposal(proposalId?: string): UndoMutationResult;
  undoMutation(mutationId?: string): UndoMutationResult;
  close(): void;
};

export type OperatorAgentHost = {
  registerProfile(profile: OperatorAgentProfile): void;
  getProfile(id: string): OperatorAgentProfile | undefined;
  listProfiles(): OperatorAgentProfile[];
  openSession(input: {
    profileId: string;
    context: unknown;
  }): OperatorAgentSession;
  /**
   * A session whose tools pass through `gate` before they run. The gate is required:
   * an eval session with no gate is refused.
   */
  openEvalSession(input: {
    profileId: string;
    context: unknown;
    gate: NonNullable<OperatorAgentToolContext["evalGate"]>;
  }): OperatorAgentSession;
};

export type WorkshopDraftContext = {
  draft: DraftPackage;
  destination?: {
    directory: string;
    pipelineFilename?: string;
  };
  /** Content hashes from the last catalog load or save (overwrite conflict checks). */
  fileHashes?: DraftFileHashes;
  /** Catalog write root for the save tool (usually the operator project). */
  projectRoot?: string;
  /** Workshop chat session that owns this host context. */
  chatSessionId?: string;
  /** Build this turn is editing. Absent when that chat is unlinked. */
  buildId?: string;
};

export type { AcceptProposalResult, ProposalArtifactDiff, UndoMutationResult };
