import { randomUUID } from "node:crypto";
import { logger as rootLogger } from "../logging/logger.js";
import {
  STAGEFLOW_GUIDE_GREETING,
  STAGEFLOW_GUIDE_PROFILE_ID,
  createStageflowGuideProfile,
  type OperatorAgentHost,
  type OperatorAgentSession,
  type WorkshopToolActivityUpdate,
} from "../operatorAgent/index.js";
import { redactString } from "../logging/redact.js";
import { buildWorkshopChatPrompt, parseWorkshopChatAttachments } from "../workshop/chatAttachments.js";
import { resolveWorkshopModel } from "../workshop/modelSettings.js";
import { ownerKeyed } from "../owner/context.js";
import { openDrafts, type DraftsSource } from "../drafts/drafts.js";
import { advanceGuideTurn, guideContextOf } from "../operatorAgent/profiles/guideConfirm.js";
import { toolPartsReplayText } from "../genui/replay.js";
import { GUIDE_PRESENT_UI_TOOL_NAMES } from "./presentUi.js";
import { GUIDE_SAVE_CARD_TOOL_NAMES } from "./saveCard.js";
import { GUIDE_UI_TOOL_NAMES } from "./showUi.js";
import {
  changeGuideThread,
  guideTitleFrom,
  readGuideThread,
  type GuideMessage,
  type GuidePart,
  type GuideThreadRecord,
} from "./threadStore.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { defineErrorTag } from "../effect/errorTag.js";

const log = rootLogger.child({ component: "guide" });

export const GUIDE_MAX_MESSAGE_CHARS = 8000;

export class GuideError extends Error {
  declare readonly _tag: "GuideError";
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "GuideError";
  }
}

defineErrorTag(GuideError, "GuideError");

export const GUIDE_TOOL_RESULT_MAX_BYTES = 20_000;
const GUIDE_TOOL_ERROR_MAX_CHARS = 300;
const GUIDE_KEPT_RESULT_TOOLS: ReadonlySet<string> = new Set([
  ...GUIDE_UI_TOOL_NAMES,
  ...GUIDE_PRESENT_UI_TOOL_NAMES,
  ...GUIDE_SAVE_CARD_TOOL_NAMES,
]);
const SECRET_KEY = /secret|password|passwd|token|api_?key/i;

export type GuideToolFrame = {
  type: "tool";
  id: string;
  name: string;
  status: "running" | "complete" | "error";
  args?: Record<string, unknown>;
  result?: unknown;
  error?: string;
};

export type GuideFrame =
  | { type: "delta"; text: string }
  | GuideToolFrame
  | { type: "done"; message: GuideMessage }
  | { type: "error"; code: string; message: string };

export type GuideChat = {
  /** Guide chat turns running now; the Host reports it so a hosted VM is not put to sleep mid-turn. */
  turnsInFlight(): number;
  isThreadRunning(threadId: string): boolean;
  abortTurn(threadId: string): boolean;
  streamTurn(input: {
    host: OperatorAgentHost;
    threadId: string;
    text: string;
    attachments?: unknown;
    model?: string | null;
    storeRoot?: string;
    /** Where the thread is kept. Default: the files under `storeRoot`. */
    drafts?: DraftsSource;
    signal?: AbortSignal;
  }): AsyncGenerator<GuideFrame>;
};

export function createGuideChat(): GuideChat {
  const sessions = new Map<string, OperatorAgentSession>();
  const running = new Set<string>();
  const turnAborts = new Map<string, AbortController>();

  async function openGuideSession(
    host: OperatorAgentHost,
    record: GuideThreadRecord,
  ): Promise<OperatorAgentSession> {
    const existing = sessions.get(ownerKeyed(record.id));
    if (existing) return existing;
    const profile = host.getProfile(STAGEFLOW_GUIDE_PROFILE_ID);
    if (!profile) throw new GuideError("guide.unavailable", 503);
    const session = host.openSession({
      profileId: STAGEFLOW_GUIDE_PROFILE_ID,
      context: { kind: "stageflow_guide" },
    });
    sessions.set(ownerKeyed(record.id), session);
    session.setContext({ ...guideContextOf(session.getContext()), threadId: record.id });
    if (record.messages.length > 0) {
      await session.prepareRestart?.(
        record.messages.map((message) => ({
          role: message.role,
          text: message.role === "assistant" ? toolPartsReplayText(message) : message.text,
        })),
      );
    }
    return session;
  }

  return {
    turnsInFlight() {
      return running.size;
    },

    isThreadRunning(threadId: string) {
      return running.has(ownerKeyed(threadId));
    },

    abortTurn(threadId: string) {
      const controller = turnAborts.get(ownerKeyed(threadId));
      if (!controller) return false;
      controller.abort();
      return true;
    },

    async *streamTurn(input) {
      const text = input.text.trim();
      const parsedAttachments = parseWorkshopChatAttachments(input.attachments);
      if (!parsedAttachments.ok) throw new GuideError("guide.attachment", 400);
      const attachments = parsedAttachments.attachments;
      if (!text && attachments.length === 0) throw new GuideError("guide.invalid", 400);
      if (text.length > GUIDE_MAX_MESSAGE_CHARS) throw new GuideError("guide.message_too_long", 413);
      const drafts = openDrafts(input.drafts ?? input.storeRoot ?? globalStageflowHome());
      // Claimed before the thread is read, so a turn never works from what another turn is still changing.
      const turnKey = ownerKeyed(input.threadId.trim());
      if (running.has(turnKey)) throw new GuideError("guide.busy", 409);
      if (input.signal?.aborted) return;

      const turnAbort = new AbortController();
      const onExternalAbort = () => turnAbort.abort();
      if (input.signal) {
        input.signal.addEventListener("abort", onExternalAbort);
      }
      turnAborts.set(turnKey, turnAbort);
      running.add(turnKey);
      let live: ReturnType<typeof createFrameQueue> | undefined;
      let record: GuideThreadRecord | null = null;
      try {
        record = await readGuideThread(input.threadId, drafts);
        if (!record) throw new GuideError("guide.not_found", 404);
        const threadId = record.id;
        const now = new Date().toISOString();
        const attachmentMeta = attachments.map(({ name, size, mediaType }) => ({ name, size, mediaType }));
        const userMessage: GuideMessage = {
          id: randomUUID(),
          role: "user",
          text,
          createdAt: now,
          ...(attachmentMeta.length > 0 ? { attachments: attachmentMeta } : {}),
        };
        const incoming =
          typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
        // Appended to the thread as it is now: its model may have been changed since it was read.
        const saved = await changeGuideThread(
          threadId,
          (latest) => ({
            ...latest,
            title: latest.title.trim() ? latest.title : guideTitleFrom(text || attachments[0]?.name || ""),
            updatedAt: now,
            messages: [...latest.messages, userMessage],
            ...(incoming ? { model: incoming } : {}),
          }),
          drafts,
        );
        if (!saved) throw new GuideError("guide.not_found", 404);
        const sessionModel = saved.model;
        // Stopped before the model was asked: the message stays, and nothing is sent.
        if (turnAbort.signal.aborted) return;

        const queue = createFrameQueue();
        live = queue;
        let streamed = "";
        const parts = createPartsRecorder();
        const session = await openGuideSession(input.host, {
          ...saved,
          messages: saved.messages.filter((message) => message.id !== userMessage.id),
        });
        const onAbort = () => {
          void session.abort();
        };
        turnAbort.signal.addEventListener("abort", onAbort);
        if (turnAbort.signal.aborted) onAbort();
        const prompt = buildWorkshopChatPrompt(text || "Please look at the attached files.", attachments, null);
        const modelId = resolveWorkshopModel({ sessionOverride: sessionModel });
        session.setContext({ ...advanceGuideTurn(session.getContext()), threadId });
        const finished = session
          .send(prompt, {
            modelId,
            onDelta: (delta) => {
              streamed += delta;
              parts.text(delta);
              queue.push({ type: "delta", text: delta });
            },
            onActivity: (update) => {
              queue.push(parts.tool(update));
            },
          })
          .then((events) => ({ ok: true as const, events }))
          .catch((err: unknown) => ({ ok: false as const, err }))
          .finally(() => queue.close());

        for await (const frame of queue.frames()) {
          yield frame;
          if (turnAbort.signal.aborted) break;
        }

        const result = await finished;
        turnAbort.signal.removeEventListener("abort", onAbort);
        if (turnAbort.signal.aborted) {
          await persistAssistant(threadId, drafts, streamed, parts.finish());
          return;
        }
        if (!result.ok) {
          if (result.err instanceof GuideError) throw result.err;
          await persistAssistant(threadId, drafts, streamed, parts.finish());
          log.warn("guide.turn.failed", "turn failed", { threadId });
          yield { type: "error", code: "guide.failed", message: "" };
          return;
        }
        const reply = assistantText(result.events) || streamed;
        const failed = result.events.some((event) => event.type === "error");
        if (failed && !reply) {
          log.warn("guide.turn.failed", "turn failed", { threadId });
          yield { type: "error", code: "guide.failed", message: "" };
          return;
        }
        if (reply.startsWith(streamed)) {
          const rest = reply.slice(streamed.length);
          if (rest) {
            parts.text(rest);
            yield { type: "delta", text: rest };
          }
        } else if (reply && reply !== streamed) {
          parts.replaceText(reply);
          yield { type: "delta", text: reply };
        }
        const answer = await persistAssistant(threadId, drafts, reply, parts.finish());
        if (answer) yield { type: "done", message: answer };
        else yield { type: "error", code: "guide.failed", message: "" };
      } catch (err) {
        if (turnAbort.signal.aborted) return;
        // A thread that could not be read is the caller's error, as a missing one is.
        if (!record || err instanceof GuideError) throw err;
        log.warn("guide.turn.failed", "turn failed", { threadId: record.id });
        yield { type: "error", code: "guide.failed", message: "" };
      } finally {
        input.signal?.removeEventListener("abort", onExternalAbort);
        live?.close();
        turnAborts.delete(turnKey);
        running.delete(turnKey);
      }
    },
  };
}

export function guideAgentInfo(host: OperatorAgentHost): { name: string; greeting: string } {
  const profile = host.getProfile(STAGEFLOW_GUIDE_PROFILE_ID);
  return {
    name: profile?.title ?? createStageflowGuideProfile().title,
    greeting: profile?.greeting ?? STAGEFLOW_GUIDE_GREETING,
  };
}

function assistantText(events: readonly { type: string; role?: string; text?: string }[]): string {
  return events
    .filter((event) => event.type === "message" && event.role === "assistant" && typeof event.text === "string")
    .map((event) => event.text ?? "")
    .filter(Boolean)
    .join("\n\n");
}

function createFrameQueue(): {
  push(frame: GuideFrame): void;
  close(): void;
  frames(): AsyncGenerator<GuideFrame>;
} {
  const items: GuideFrame[] = [];
  let pending: ((frame: GuideFrame | null) => void) | null = null;
  let closed = false;
  return {
    push(frame) {
      if (closed) return;
      if (pending) {
        const resolve = pending;
        pending = null;
        resolve(frame);
      } else {
        items.push(frame);
      }
    },
    close() {
      closed = true;
      pending?.(null);
      pending = null;
    },
    async *frames() {
      while (true) {
        const next = await new Promise<GuideFrame | null>((resolve) => {
          if (items.length > 0) {
            resolve(items.shift() ?? null);
            return;
          }
          if (closed) {
            resolve(null);
            return;
          }
          pending = resolve;
        });
        if (!next) return;
        yield next;
      }
    },
  };
}

function scrubSecrets(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = key === "secrets" || (SECRET_KEY.test(key) && typeof child === "string")
        ? "[redacted]"
        : scrubSecrets(child);
    }
    return out;
  }
  return value;
}

function boundedResult(name: string, result: unknown): unknown {
  const scrubbed = scrubSecrets(result);
  if (GUIDE_KEPT_RESULT_TOOLS.has(name)) return scrubbed;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(scrubbed) ?? "");
  } catch {
    return { truncated: true };
  }
  return bytes > GUIDE_TOOL_RESULT_MAX_BYTES ? { truncated: true } : scrubbed;
}

function boundedArgs(args: Record<string, unknown>): Record<string, unknown> {
  const scrubbed = scrubSecrets(args) as Record<string, unknown>;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(scrubbed));
  } catch {
    return { truncated: true };
  }
  return bytes > GUIDE_TOOL_RESULT_MAX_BYTES ? { truncated: true } : scrubbed;
}

function shortError(message: string | undefined): string {
  const text = redactString((message ?? "").trim()) || "tool_failed";
  return text.length > GUIDE_TOOL_ERROR_MAX_CHARS ? `${text.slice(0, GUIDE_TOOL_ERROR_MAX_CHARS - 1)}…` : text;
}

type RunningToolPart = {
  type: "tool";
  id: string;
  name: string;
  status: "running";
  args?: Record<string, unknown>;
};

function createPartsRecorder(): {
  text(delta: string): void;
  replaceText(text: string): void;
  tool(update: WorkshopToolActivityUpdate): GuideToolFrame;
  finish(): GuidePart[];
} {
  let parts: Array<GuidePart | RunningToolPart> = [];
  let pending = "";
  const flush = () => {
    if (!pending) return;
    parts.push({ type: "text", text: pending });
    pending = "";
  };
  return {
    text(delta) {
      pending += delta;
    },
    replaceText(text) {
      parts = parts.filter((part) => part.type !== "text");
      pending = text;
    },
    tool(update) {
      const base = { type: "tool" as const, id: update.id, name: update.name };
      let frame: GuideToolFrame;
      if (update.status === "running") {
        frame = { ...base, status: "running", ...(update.args ? { args: boundedArgs(update.args) } : {}) };
      } else if (update.status === "complete") {
        frame = { ...base, status: "complete", ...(update.result !== undefined ? { result: boundedResult(update.name, update.result) } : {}) };
      } else {
        frame = { ...base, status: "error", error: shortError(update.errorMessage) };
      }
      const index = parts.findIndex((part) => part.type === "tool" && part.id === update.id && part.status === "running");
      if (frame.status === "running") {
        if (index !== -1) return frame;
        flush();
        parts.push({ ...base, status: "running", ...(frame.args ? { args: frame.args } : {}) });
        return frame;
      }
      const started = index === -1 ? undefined : (parts[index] as RunningToolPart);
      const done: GuidePart = {
        ...base,
        status: frame.status,
        ...(started?.args ? { args: started.args } : {}),
        ...(frame.result !== undefined ? { result: frame.result } : {}),
        ...(frame.error !== undefined ? { error: frame.error } : {}),
      };
      if (index === -1) {
        flush();
        parts.push(done);
      } else {
        parts[index] = done;
      }
      return frame;
    },
    finish() {
      flush();
      return parts.map((part) =>
        part.type === "tool" && part.status === "running"
          ? { ...part, status: "error" as const, error: "guide.tool_interrupted" }
          : (part as GuidePart),
      );
    },
  };
}

async function persistAssistant(
  threadId: string,
  drafts: DraftsSource,
  text: string,
  parts: GuidePart[] = [],
): Promise<GuideMessage | null> {
  const reply = text.trim();
  if (!reply && !parts.some((part) => part.type === "tool")) return null;
  const message: GuideMessage = {
    id: randomUUID(),
    role: "assistant",
    text: reply,
    createdAt: new Date().toISOString(),
    ...(parts.length > 0 ? { parts } : {}),
  };
  const saved = await changeGuideThread(threadId, (latest) => ({
    ...latest,
    updatedAt: message.createdAt,
    messages: [...latest.messages, message],
  }), drafts);
  return saved ? message : null;
}
