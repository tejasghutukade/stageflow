import type { ProviderErrorDetail } from "../types/providerError.js";
import { Cause, Effect, Exit } from "effect";
import type { StageBuiltinToolName } from "../tools/stageToolNames.js";
import { runEffect } from "../effect/runEffect.js";
import type { StageEnvelope, TerminalEnvelope } from "../types/envelope.js";
import type { CompletionContract } from "../types/completion.js";
import type { CloneEmitContext, ForkEmitContext } from "../types/forkChoice.js";
import type { LoadedStageConfig } from "../types/stage.js";
import type { FeedbackLoopConfig } from "../types/pipeline.js";
import type { TaskFile } from "../types/task.js";
import type { StageActivityEvent } from "./activity.js";
import type { ResolvedMcpServers } from "../config/resolveStageMcpServers.js";
import type { StageRoots } from "../runtime/stageRoots.js";
import type { StageEmail } from "../email/host.js";
import type { StageChannels } from "../channels/host.js";
import type { StageMemory } from "../memory/access.js";
import type { QaExchange } from "../hitl/qaTrail.js";
import type { StageUsage } from "../types/usage.js";
import type { SessionPublishBody, SessionPublishSuccess } from "../artifacts/sessionPublish.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  StagePortService,
  stageHandleLayer,
  stagePortFromInstance,
} from "./stagePortEffect.js";

/** Opaque to runtime; adapters interpret. */
export type StageResumeToken = string;

export type StageSessionMode =
  | "fresh"
  | "waiting_resume"
  | "feedback_resume"
  | "timeout_resume"
  | "new_session";

export type StageRepairContext = {
  prior_attempt: number;
  /** Operator-authored instructions for an explicitly approved manual retry. */
  operator_guidance?: string;
  failed_checks?: Array<{
    id: string;
    type: string;
    evidence_preview?: string;
  }>;
};

export type FeedbackLoopContext = {
  loop_id: string;
  replay_id: string;
  source_stage_id: string;
  target_stage_id: string;
  /** Original send-back envelope from the source (feedback + artifacts). */
  feedback_envelope: StageEnvelope;
  /** One-based replay number for this send-back. */
  replay_number: number;
  max_replays: number;
  remaining_replays: number;
  is_final_replay: boolean;
  replay_session: "resume" | "new_session";
  /** Persistent stages on the active target→source route, forward order. */
  route_stage_ids: string[];
  /** Prior pass/session identity for THIS stage when resuming, if any. */
  prior_stage_attempt?: number;
  prior_pass_status?: string;
  /** Active fork generation for this stage's parent fan-out, if any. */
  active_fork_generation_id?: string;
  active_fork_clone_stage_ids?: string[];
};

export type StageRunInput = {
  roots: StageRoots;
  /** The run's stored owner. */
  owner: OwnerScope;
  /**
   * Catalog project that owns `functions/`. Unbound stages use the run
   * workspace as `roots.cwd`, which does not contain that directory.
   */
  projectRoot?: string;
  stage: LoadedStageConfig;
  /**
   * The built-in file and shell tools the Host lets this stage use; left out means all of them. One left out is not
   * registered or named in the prompt. Set by `withStageBuiltinTools`.
   */
  builtinTools?: readonly StageBuiltinToolName[];
  /** Runtime instance id (`work~2`). Defaults to `stage.id` when omitted. */
  stageId?: string;
  /** Owning pipeline run, when the Host has one. Used to pin function tools. */
  runId?: string;
  task: TaskFile;
  priorEnvelope: StageEnvelope | null;
  priorEnvelopes?: StageEnvelope[];
  priorEnvelopesByStage?: Record<string, TerminalEnvelope | TerminalEnvelope[]>;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  resolvedMcpServers?: ResolvedMcpServers;
  resumeToken?: StageResumeToken;
  /** Launch/session mode; omitted is treated as `"fresh"`. */
  sessionMode?: StageSessionMode;
  /** Optional observe hook; HITL wait/answer uses openStage beside this. */
  onActivity?: (event: StageActivityEvent) => void;
  /** Optional raw assistant-text-delta sink, fired alongside onActivity, not instead of it. */
  onAssistantTextDelta?: (delta: string) => void;
  skillFilePath?: string;
  /** Thinking level recorded on the run; reused on retry when the model ref names none. */
  frozenThinkingLevel?: string;
  email?: StageEmail;
  channels?: StageChannels;
  /** Memories attached to this stage. The host reads and replaces the page. */
  memory?: StageMemory;
  /** Refreshed memory prompt; preferred over deriving from `memory` at prompt build time. */
  memoryPrompt?: string;
  /** Bundled browser skill; set by the runtime when the stage has `browser`. */
  browserSkillFilePath?: string;
  /** The stage's `AGENT_BROWSER_*` env. A stage worker also has it in `process.env`; an in-process stage only here. */
  browserEnv?: Record<string, string>;
  /**
   * The curated stage environment, set only when the loop runs in the Host (`inprocess` mode). Every
   * command a host executor runs gets exactly this environment, never the Host's.
   */
  execEnv?: Record<string, string>;
  forkEmitContext?: ForkEmitContext;
  cloneEmitContext?: CloneEmitContext;
  /** Declared source policy; successful emits must continue or send work back. */
  feedbackLoopEmitContext?: FeedbackLoopConfig;
  /** Replay context for stages being replayed (and typically the source on send-back). */
  feedbackLoopContext?: FeedbackLoopContext;
  /** Frozen pipeline-owned checks that must pass before Stageflow advances. */
  completionContract?: CompletionContract;
  /** Compact evidence from the failed verification that triggered this repair. */
  repairContext?: StageRepairContext;
  /** Live attempt-scoped QA trail; read at emit execute time, not bootstrap time. */
  readQaTrail?: () => QaExchange[] | Promise<QaExchange[]>;
  /** Host publish for an opted-in stage. The worker uses IPC; in-process runs call the store. */
  publishArtifact?: (body: SessionPublishBody) => Promise<SessionPublishSuccess>;
  /** Ids published by this run, stage, and attempt. Used when `artifacts.expect` is set. */
  publishedArtifactIds?: () => Promise<readonly string[]>;
  /** Optional: record the provider-resolved model after resolveCliModel. */
  onResolvedModel?: (info: {
    ref?: string;
    stageId: string;
    model: string;
    thinkingLevel?: string;
    /** Set when the authored ref was matched to a different model id. */
    remapped?: { authored: string; resolved: string };
  }) => void | Promise<void>;
};

export function runtimeStageId(input: Pick<StageRunInput, "stage" | "stageId">): string {
  return input.stageId ?? input.stage.id;
}

export type StageRunResult =
  | { ok: true; envelope: StageEnvelope; usage?: StageUsage }
  | {
      ok: false;
      reason: string;
      envelope?: StageEnvelope;
      usage?: StageUsage;
      /** Set when the attempt ended on a provider error. */
      providerError?: ProviderErrorDetail;
    };

/** Opaque wait-request blob; T2 owns concrete prompt shapes later. */
export type OpaqueWaitRequest = unknown;

/** Opaque answer blob; T2 owns concrete answer shapes later. */
export type OpaqueAnswer = unknown;

export type StageHandleCloseOptions = {
  /** Keep an in-flight ask_operator tool call open for cross-process resume. */
  park?: boolean;
};

export type StageHandleEvent =
  | { status: "waiting_for_input"; request: OpaqueWaitRequest }
  | { status: "completed"; result: StageRunResult };

/**
 * Live stage session handle. Runtime pulls wait-or-complete via `next()`,
 * unblocks with `deliverAnswer`, and releases with `close`.
 */
export interface StageHandle {
  readonly stageId: string;
  next(): Promise<StageHandleEvent>;
  deliverAnswer(answer: OpaqueAnswer): void;
  close(options?: StageHandleCloseOptions): Promise<void>;
}

export interface StagePort {
  openStage(input: StageRunInput): StageHandle;
  runStage(input: StageRunInput): Promise<StageRunResult>;
}

/** A port whose every stage gets only these built-in tools. Undefined leaves the port as it is. */
export function withStageBuiltinTools(
  port: StagePort,
  builtinTools: readonly StageBuiltinToolName[] | undefined,
): StagePort {
  if (builtinTools === undefined) return port;
  return {
    openStage: (input) => port.openStage({ ...input, builtinTools }),
    runStage: (input) => port.runStage({ ...input, builtinTools }),
  };
}

/** Thin non-HITL wrapper: open → next; unexpected wait fails closed. */
export async function runStageViaOpen(
  port: Pick<StagePort, "openStage">,
  input: StageRunInput,
): Promise<StageRunResult> {
  const opened = Effect.runSyncExit(
    Effect.gen(function* () {
      const stagePort = yield* StagePortService;
      return yield* stagePort.open(input);
    }).pipe(Effect.provide(stagePortFromInstance(port))),
  );
  if (Exit.isFailure(opened)) {
    throw Cause.squash(opened.cause);
  }
  const handle = opened.value;
  try {
    const event = await runEffect(
      Effect.gen(function* () {
        const stagePort = yield* StagePortService;
        return yield* stagePort.next(handle);
      }).pipe(Effect.provide(stageHandleLayer(handle))),
    );
    if (event.status === "waiting_for_input") {
      return {
        ok: false,
        reason: "stage requested wait; use openStage/deliverAnswer",
      };
    }
    return event.result;
  } finally {
    await runEffect(
      Effect.gen(function* () {
        const stagePort = yield* StagePortService;
        yield* stagePort.close(handle);
      }).pipe(Effect.provide(stagePortFromInstance(port))),
    );
  }
}

/** Wrap a single-shot runner as a handle that never waits (Pi U2 shim). */
export function createCompletedOnlyStageHandle(options: {
  stageId: string;
  run: () => Promise<StageRunResult>;
}): StageHandle {
  let settled: StageHandleEvent | undefined;
  let closed = false;
  const runPromise = options.run().then((result) => {
    settled = { status: "completed", result };
    return settled;
  });

  return {
    stageId: options.stageId,
    async next() {
      if (closed) {
        return {
          status: "completed",
          result: { ok: false, reason: "stage handle closed" },
        };
      }
      if (settled) return settled;
      return runPromise;
    },
    deliverAnswer() {},
    async close() {
      closed = true;
      await runPromise.catch(() => undefined);
    },
  };
}
