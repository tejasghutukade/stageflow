import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentDefinition } from "../../config/loadAgent.js";
import { assertConsumerWebChatPublication } from "../consumerSafety.js";
import { grantedStageflowTools } from "../../toolkit/meta.js";
import type { AgentChatController } from "../chatTurn.js";
import { isAgentError, type AgentLimitKind } from "../errors.js";
import { consumerSessionCurrent, type AgentService } from "../service.js";
import type { AgentMessage, AgentSession } from "../store.js";
import { BodyError, readJsonBody, writeFrame } from "../ndjson.js";
import { SlidingWindowLimiter } from "../../util/slidingWindowLimiter.js";
import type { ConsumerAuthorization } from "../../identity/authorization.js";
import { ConsumerAccessError } from "../../identity/types.js";
import { HostNotAcceptingError } from "../../runtime/hostWorkGate.js";
import { webChatVisitorAssistantText, webChatVisitorParts } from "../../channels/renderUiPart.js";
import type { StepUpOutcome } from "../../identity/stepUp.js";
import type { UiPartArtifactRef } from "../../artifacts/uiPart.js";
import { UI_PART_KIND_ARTIFACT_REF } from "../../artifacts/uiPart.js";
import type { ArtifactStorePort } from "../../artifacts/storePort.js";
import { runWithOwner } from "../../owner/context.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { agentRootKey, type AgentRootsSource } from "../projectRoot.js";
import { agentProjectKey } from "../store.js";
import { readVisitorArtifact, sessionArtifactVisible, type VisitorArtifactView } from "./visitorArtifacts.js";

const SOURCE = "web_public";
const MAX_THREADS = 50;
const MAX_BODY_BYTES = 256 * 1024;
const RESOLVE_TTL_MS = 1_000;
const WAIT_POLL_MS = 1_000;
const VISITOR_ID = /^[A-Za-z0-9_-]{16,64}$/;

export type PublicChatOptions = {
  consumerAuthorization?: ConsumerAuthorization;
  service: AgentService;
  chat: AgentChatController;
  /**
   * Every (owner, project root) whose web chat agents this surface serves. A slug resolves to exactly one of them, and
   * everything that request does (the turn, session reads, artifacts, rate limits) runs in that agent's owner scope
   * and root. A slug two roots claim is unavailable.
   */
  roots: AgentRootsSource;
  /**
   * The one owner whose consumer identity `consumerAuthorization` keeps, when it is not read per owner: authenticated
   * web chat of another owner's agent is refused. Leave it out when `consumerAuthorization` follows the current owner.
   */
  identityOwner?: OwnerScope;
  /** Extra origins allowed to call the API from a browser (a page hosted elsewhere). Same-origin always works. */
  allowedOrigins?: string[];
  /** Advertised sandbox origins when the listener is up (for HTML cards and live HTML artifacts). */
  sandboxOrigins?: () => readonly string[];
  /** Session-artifact lookup. Absent means visitors see no artifact refs and the read route answers 404. */
  artifacts?: {
    store: ArtifactStorePort;
    owner: OwnerScope;
  };
  now?: () => number;
  logError?: (message: string) => void;
};

/** The agent a slug names, with the owner and root it belongs to. */
type Resolved = { agentId: string; definition: AgentDefinition; projectRoot: string; owner: OwnerScope };

/** One root's link: the agent it serves (null while that agent does not serve it), and whether that agent holds its Host-wide claim. */
type RootLink = { agentId: string; target: Resolved | null; held: boolean };

/** One root's links, by slug. */
type RootClaims = { owner: OwnerScope; projectRoot: string; slugs: Map<string, RootLink> };

type SlugIndex = {
  at: number;
  changes: number;
  /** Slug to agent; null for a link that is held but not served, or that more than one root carries unclaimed. */
  slugs: Map<string, Resolved | null>;
  /** Slugs whose agent holds the Host-wide claim: no unread root can hold them too. */
  held: Set<string>;
  /** Each root's claims as last read, carried into the next build when that root cannot be read. */
  roots: Map<string, RootClaims>;
  /** Owners with a root never read successfully: their links are unknown, so another owner's slug might be theirs. */
  unreadOwners: Set<string>;
};

const FRIENDLY: Record<string, { status: number; message: string }> = {
  "identity.verification_required": { status: 401, message: "Sign in to continue." },
  "identity.not_available": { status: 404, message: "This chat isn't available." },
  "identity.setup_required": { status: 503, message: "This chat requires administrator setup." },
  "web_chat.unavailable": { status: 404, message: "This chat isn't available." },
  "web_chat.rate_limited": { status: 429, message: "You're sending messages too quickly. Please wait a moment." },
  "web_chat.message_too_long": { status: 413, message: "That message is too long." },
  "web_chat.busy": { status: 409, message: "Still working on your last message." },
  "web_chat.limit_reached": { status: 409, message: "This conversation has reached its limit. Start a new one." },
  "web_chat.invalid": { status: 400, message: "That request wasn't understood." },
  "web_chat.forbidden_origin": { status: 403, message: "This chat can't be used from this site." },
  "web_chat.failed": { status: 500, message: "Something went wrong. Please try again." },
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isLoopbackName(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || hostname === "::1" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

class WebChatError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterSec?: number,
    message?: string,
    readonly limit?: AgentLimitKind,
  ) {
    super(message ?? FRIENDLY[code]?.message ?? code);
  }
}

function errorFrame(error: WebChatError): Record<string, unknown> {
  return {
    type: "error",
    code: error.code,
    message: error.message,
    ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
    ...(error.limit !== undefined ? { limit: error.limit } : {}),
  };
}

function toWebChatError(error: unknown): WebChatError {
  if (error instanceof HostNotAcceptingError) return new WebChatError(error.code, undefined, error.message);
  if (error instanceof ConsumerAccessError) return new WebChatError(error.code);
  if (error instanceof WebChatError) return error;
  if (isAgentError(error)) {
    if (error.code === "agent.limit_reached") return new WebChatError("web_chat.limit_reached", undefined, undefined, error.limit);
    if (error.code === "agent.session_busy") return new WebChatError("web_chat.busy");
    if (error.code === "agent.disabled" || error.code === "agent.not_found" || error.code === "agent.archived") {
      return new WebChatError("web_chat.unavailable");
    }
    if (error.code === "agent.guardrail_blocked") {
      return new WebChatError("web_chat.failed", undefined, "I can't help with that. Try asking differently.");
    }
  }
  return new WebChatError("web_chat.failed");
}

export class PublicWebChat {
  private readonly limiter = new SlidingWindowLimiter();
  private index: SlugIndex | undefined;
  private building: Promise<SlugIndex> | undefined;
  /** When the root list last failed with no index to fall back to, so a failing list is not read on every request. */
  private rootsFailedAt: number | undefined;
  private readonly now: () => number;

  constructor(private readonly options: PublicChatOptions) {
    this.now = options.now ?? Date.now;
  }

  /** True when `pathname` belongs to this surface (the caller then must not fall through). */
  static owns(pathname: string): boolean {
    return pathname.startsWith("/api/public/chat/");
  }

  async handle(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<boolean> {
    if (!PublicWebChat.owns(pathname)) return false;
    this.applyCors(req, res);
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }
    try {
      const parts = pathname.slice("/api/public/chat/".length).replace(/\/+$/, "").split("/");
      const [slug = "", threads, threadId, messages] = parts;
      if (parts.length === 2 && threads === "step-up" && method === "GET") return await this.stepUp(req, res, slug);
      if (parts.length === 2 && threads === "admission" && method === "POST") {
        this.assertOrigin(req);
        const target = await this.resolve(slug);
        return await this.as(target, async () => {
          if (target.definition.web_chat.access !== "authenticated" || !this.options.consumerAuthorization) throw new ConsumerAccessError("identity.setup_required");
          const body = await readJson(req);
          if (Object.keys(body).some((key) => key !== "connectionId" && key !== "assertion")
            || typeof body.connectionId !== "string" || typeof body.assertion !== "string") throw new WebChatError("web_chat.invalid");
          this.throttle(req.socket.remoteAddress ?? "unknown", req, target, "thread");
          const admitted = await this.options.consumerAuthorization.admit(body.connectionId, target.agentId, body.assertion);
          const stepUp = readStepUpCookie(req);
          if (stepUp) await this.options.consumerAuthorization.completeStepUpFromWebSession(stepUp, admitted.sessionId, target.agentId);
          return this.json(res, 201, { token: admitted.token, tokenType: "Bearer", expiresIn: Math.max(0, Math.floor((admitted.expiresAt - this.now()) / 1000)) });
        });
      }
      if (parts.length === 3 && threads === "oidc" && (threadId === "start" || threadId === "callback")) {
        const target = await this.resolve(slug);
        return await this.as(target, async () => {
          if (target.definition.web_chat.access !== "authenticated" || !this.options.consumerAuthorization) throw new ConsumerAccessError("identity.setup_required");
          if (threadId === "start") {
            this.assertOrigin(req);
            if (method !== "POST") throw new WebChatError("web_chat.invalid");
            const body = await readJson(req);
            if (Object.keys(body).some((key) => key !== "connectionId") || typeof body.connectionId !== "string") throw new WebChatError("web_chat.invalid");
            this.throttle(req.socket.remoteAddress ?? "unknown", req, target, "thread");
            const started = await this.options.consumerAuthorization.startOidc(body.connectionId, target.agentId);
            res.setHeader("Set-Cookie", oidcCookie(slug, started.state, 600));
            return this.json(res, 200, { authorizationUrl: started.authorizationUrl });
          }
          if (method !== "GET") throw new WebChatError("web_chat.invalid");
          const stepUpToken = readStepUpCookie(req);
          if (stepUpToken) return await this.completeStepUp(req, res, slug, target, stepUpToken);
          const currentUrl = this.options.consumerAuthorization.requestUrl(typeof req.headers.host === "string" ? req.headers.host : undefined, req.url ?? "/");
          const state = currentUrl.searchParams.get("state") ?? "";
          if (readCookie(req, "sf_oidc") !== state) throw new ConsumerAccessError("identity.verification_required");
          const admitted = await this.options.consumerAuthorization.completeOidc(target.agentId, currentUrl);
          res.setHeader("Set-Cookie", oidcCookie(slug, "", 0));
          return this.json(res, 201, { token: admitted.token, tokenType: "Bearer", expiresIn: Math.max(0, Math.floor((admitted.expiresAt - this.now()) / 1000)) });
        });
      }
      const artifactRoute = threads === "threads" && parts.length >= 5 && parts[3] === "artifacts";
      const shapeOk =
        parts.length === 1 ||
        artifactRoute ||
        (threads === "threads" && (parts.length === 2 || parts.length === 3 || (parts.length === 4 && messages === "messages")));
      if (!shapeOk) throw new WebChatError("web_chat.unavailable");
      const target = await this.resolve(slug);
      return await this.as(target, async () => {
        if (parts.length === 1) {
          if (method !== "GET") throw new WebChatError("web_chat.invalid");
          const sandboxOrigins = this.sandboxOriginsForAgent(target.definition, req);
          return this.json(res, 200, {
            agent: {
              name: target.definition.name,
              greeting: target.definition.greeting ?? null,
              ...(sandboxOrigins ? { sandboxOrigins } : {}),
            },
          });
        }
        if (method === "POST") this.assertOrigin(req);
        const protectedChat = target.definition.web_chat.access === "authenticated";
        const visitor = protectedChat ? await this.consumerSession(req, target) : this.visitorOf(req);
        if (parts.length === 2) return await this.collection(req, res, method, target, visitor);
        const session = await this.ownedSession(target, visitor, decodeURIComponent(threadId!));
        if (protectedChat) await this.validateProtectedSession(target, visitor, session);
        if (artifactRoute) {
          if (method !== "GET") throw new WebChatError("web_chat.invalid");
          let ref = "";
          try {
            ref = decodeURIComponent(parts.slice(4).join("/"));
          } catch {
            throw new WebChatError("web_chat.unavailable");
          }
          return await this.artifact(req, res, target, session, ref);
        }
        if (parts.length === 4) {
          if (method !== "POST") throw new WebChatError("web_chat.invalid");
          return await this.send(req, res, target, visitor, session);
        }
        if (method !== "GET") throw new WebChatError("web_chat.invalid");
        const detail = await this.options.service.getSession(target.projectRoot, session.id);
        if (protectedChat) await this.validateProtectedSession(target, visitor, detail.session);
        return this.json(res, 200, {
          thread: this.threadView(detail.session),
          status: detail.session.status === "running" || detail.session.status === "waiting" ? detail.session.status : "open",
          messages: await Promise.all(detail.messages.map((message) => this.messageView(message, session, target))),
        });
      });
    } catch (error) {
      const failure = toWebChatError(error);
      if (failure.code === "web_chat.failed") this.options.logError?.(`public web chat failed: ${error instanceof Error ? error.message : String(error)}`);
      if (res.headersSent) {
        if (!res.writableEnded) res.end(`${JSON.stringify(errorFrame(failure))}\n`);
        return true;
      }
      if (failure.retryAfterSec !== undefined) res.setHeader("Retry-After", String(failure.retryAfterSec));
      const { type: _type, ...body } = errorFrame(failure);
      return this.json(res, (FRIENDLY[failure.code] ?? FRIENDLY["web_chat.failed"]!).status, body);
    }
  }

  /* ---------- step-up links (a person opens these from an email, so they answer with a page) ---------- */

  /** Opens a step-up link: checks it, then sends the browser straight to the agent's sign-in provider. */
  private async stepUp(req: IncomingMessage, res: ServerResponse, slug: string): Promise<boolean> {
    const token = new URL(req.url ?? "/", "http://local").searchParams.get("token") ?? "";
    let target: Resolved;
    try {
      target = await this.resolve(slug);
    } catch {
      return page(res, 404, STEP_UP_PAGES.unavailable);
    }
    return await this.as(target, async () => {
      try {
        this.throttle(req.socket.remoteAddress ?? "unknown", req, target, "thread");
      } catch {
        return page(res, 429, STEP_UP_PAGES.busy);
      }
      // The consumer identity of the agent's owner: read in its scope.
      const auth = this.options.consumerAuthorization;
      if (!auth || token.length < 16 || await auth.stepUpAgent(token) !== target.agentId) return page(res, 401, STEP_UP_PAGES.expired);
      const signIn = await auth.stepUpSignIn(target.agentId);
      if (!signIn || signIn.slug !== slug) return page(res, 503, STEP_UP_PAGES.unavailable);
      let started: { authorizationUrl: string; state: string };
      try {
        started = await auth.startOidc(signIn.connectionId, target.agentId);
      } catch (error) {
        this.options.logError?.(`step-up sign-in could not start: ${error instanceof Error ? error.message : String(error)}`);
        return page(res, 503, STEP_UP_PAGES.busy);
      }
      res.writeHead(302, {
        Location: started.authorizationUrl,
        "Set-Cookie": [stepUpCookie(slug, token, 600), oidcCookie(slug, started.state, 600)],
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return true;
    });
  }

  /** The provider's callback for a step-up sign-in: raises the channel conversation, never hands out a chat bearer. */
  private async completeStepUp(req: IncomingMessage, res: ServerResponse, slug: string, target: Resolved, token: string): Promise<boolean> {
    const auth = this.options.consumerAuthorization!;
    res.setHeader("Set-Cookie", [oidcCookie(slug, "", 0), stepUpCookie(slug, "", 0)]);
    const currentUrl = auth.requestUrl(typeof req.headers.host === "string" ? req.headers.host : undefined, req.url ?? "/");
    const state = currentUrl.searchParams.get("state") ?? "";
    if (state.length === 0 || readCookie(req, "sf_oidc") !== state) return page(res, 401, STEP_UP_PAGES.failed);
    let outcome: StepUpOutcome;
    try {
      const admitted = await auth.completeOidc(target.agentId, currentUrl);
      outcome = await auth.completeStepUpFromWebSession(token, admitted.sessionId, target.agentId);
    } catch {
      return page(res, 401, STEP_UP_PAGES.failed);
    }
    if (outcome === "completed") return page(res, 200, STEP_UP_PAGES.completed);
    return page(res, outcome === "account_mismatch" ? 403 : 401, outcome === "account_mismatch" ? STEP_UP_PAGES.mismatch : STEP_UP_PAGES.expired);
  }

  private async collection(req: IncomingMessage, res: ServerResponse, method: string, target: Resolved, visitor: string): Promise<boolean> {
    const { service } = this.options;
    const { projectRoot } = target;
    if (method === "GET") {
      const sessions = await service.listSessionsForRef(projectRoot, target.agentId, this.source(target), visitor, MAX_THREADS);
      if (target.definition.web_chat.access === "authenticated") {
        for (const session of sessions) await this.validateProtectedSession(target, visitor, session);
      }
      return this.json(res, 200, { threads: sessions.map((session) => this.threadView(session)) });
    }
    if (method !== "POST") throw new WebChatError("web_chat.invalid");
    this.throttle(visitor, req, target, "thread");
    const existing = await service.listSessionsForRef(projectRoot, target.agentId, this.source(target), visitor, MAX_THREADS);
    if (existing.length >= MAX_THREADS) {
      throw new WebChatError("web_chat.limit_reached", undefined, "You have too many conversations. Please reuse an earlier one.");
    }
    const session = await service.openSession(projectRoot, target.agentId, { source: this.source(target), sourceRef: visitor });
    if (target.definition.web_chat.access === "authenticated") await this.options.consumerAuthorization!.bind(session.id, visitor, target.agentId, session.revision);
    return this.json(res, 201, { thread: this.threadView(session) });
  }

  private threadView(session: AgentSession): { id: string; title: string; updatedAt: string } {
    return { id: session.id, title: session.title ?? "New chat", updatedAt: session.updatedAt };
  }

  private async messageView(
    message: AgentMessage,
    session: AgentSession,
    target: Resolved,
  ): Promise<{ id: string; role: AgentMessage["role"]; text: string; createdAt: string; parts?: AgentMessage["parts"] }> {
    let text = message.text;
    let parts = message.parts;
    if (message.role === "assistant" && message.parts?.length) {
      const summarized = message.parts.filter((part) => part.kind !== UI_PART_KIND_ARTIFACT_REF);
      text = webChatVisitorAssistantText({ ...message, parts: summarized });
      const allow = this.visitorSeesArtifacts(target);
      const visible = new Set<UiPartArtifactRef>();
      if (allow) {
        for (const part of message.parts) {
          if (part.kind === UI_PART_KIND_ARTIFACT_REF && (await this.artifactVisible(session.id, part))) visible.add(part);
        }
      }
      parts = webChatVisitorParts(message.parts, { keepArtifact: (part) => visible.has(part) });
    }
    return {
      id: message.id,
      role: message.role,
      text,
      createdAt: message.createdAt,
      ...(parts?.length ? { parts } : {}),
    };
  }

  private visitorSeesArtifacts(target: Resolved): boolean {
    if (target.definition.web_chat.access === "authenticated") return true;
    return target.definition.web_chat.public_tools === true;
  }

  private async artifactVisible(sessionId: string, part: UiPartArtifactRef): Promise<boolean> {
    const store = this.options.artifacts?.store;
    if (!store) return false;
    return sessionArtifactVisible(store, this.options.artifacts!.owner, sessionId, part, new Date(this.now()).toISOString());
  }

  private async artifact(req: IncomingMessage, res: ServerResponse, target: Resolved, session: AgentSession, ref: string): Promise<boolean> {
    if (!this.visitorSeesArtifacts(target)) throw new WebChatError("web_chat.unavailable");
    const store = this.options.artifacts?.store;
    if (!store) throw new WebChatError("web_chat.unavailable");
    const versionParam = new URL(req.url ?? "/", "http://local").searchParams.get("version");
    let version: number | undefined;
    if (versionParam !== null) {
      if (!/^[1-9]\d*$/.test(versionParam)) throw new WebChatError("web_chat.unavailable");
      version = Number(versionParam);
      if (!Number.isSafeInteger(version)) throw new WebChatError("web_chat.unavailable");
    }
    let view: VisitorArtifactView | null;
    try {
      view = await readVisitorArtifact(store, this.options.artifacts!.owner, session.id, ref, version, new Date(this.now()).toISOString());
    } catch {
      view = null;
    }
    if (!view) throw new WebChatError("web_chat.unavailable");
    return this.json(res, 200, view);
  }

  private async ownedSession(target: Resolved, visitor: string, threadId: string): Promise<AgentSession> {
    const found = (await this.options.service.listSessionsForRef(target.projectRoot, target.agentId, this.source(target), visitor, 500)).find((session) => session.id === threadId);
    if (!found) throw new WebChatError("web_chat.unavailable");
    return found;
  }

  /* ---------- sending ---------- */

  private async send(req: IncomingMessage, res: ServerResponse, target: Resolved, visitor: string, session: AgentSession): Promise<boolean> {
    const { service, chat } = this.options;
    const { projectRoot } = target;
    this.throttle(visitor, req, target, "message");
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length === 0) throw new WebChatError("web_chat.invalid");
    if (text.length > target.definition.web_chat.max_message_chars) throw new WebChatError("web_chat.message_too_long");
    const current = await service.getSession(projectRoot, session.id);
    if (current.session.status === "running" || current.session.status === "waiting") throw new WebChatError("web_chat.busy");

    res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    let finished = false;
    let writes = Promise.resolve();
    const write = (frame: unknown) => {
      writes = writes.then(async () => {
        if (target.definition.web_chat.access === "authenticated") await this.validateProtectedSession(target, visitor, session);
        await writeFrame(res, frame);
      });
      void writes.catch(() => undefined);
    };
    res.once("close", () => {
      if (!finished) chat.stop(session.id);
    });

    // An operator may need to approve a tool: tell the visitor once per pending approval, never what it is.
    let announced: string | null = null;
    const watcher = setInterval(() => {
      void (async () => {
        try {
          const pending = await service.pendingApprovalFor(projectRoot, session.id);
          if (pending && pending !== announced) {
            announced = pending;
            write({ type: "waiting" });
          }
        } catch {
          // a lookup failure must not fail the turn
        }
      })();
    }, WAIT_POLL_MS);

    try {
      const detail = await chat.send({
        projectRoot,
        agentId: target.agentId,
        sessionId: session.id,
        text,
        source: SOURCE,
        ...(target.definition.web_chat.access === "authenticated" ? { consumerSessionId: visitor } : {}),
        onDelta: (delta) => write({ type: "delta", text: delta }),
        onUiPreview: (preview) =>
          write({
            type: "ui_preview",
            phase: preview.phase,
            ...(preview.phase === "error" ? { message: preview.message } : {}),
          }),
      });
      finished = true;
      if (target.definition.web_chat.access === "authenticated") await this.validateProtectedSession(target, visitor, session);
      const reply = [...detail.messages].reverse().find((message) => message.role === "assistant");
      write(
        reply
          ? { type: "done", message: await this.messageView(reply, session, target) }
          : { type: "done", message: null },
      );
      await writes;
    } catch (error) {
      finished = true;
      const failure = toWebChatError(error);
      if (failure.code === "web_chat.failed") this.options.logError?.(`public web chat turn failed: ${error instanceof Error ? error.message : String(error)}`);
      await writes.catch(() => undefined);
      writes = writeFrame(res, errorFrame(failure));
    } finally {
      clearInterval(watcher);
      await writes.catch(() => undefined);
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    return true;
  }

  /* ---------- plumbing ---------- */

  private source(target: Resolved): string {
    return target.definition.web_chat.access === "authenticated" ? "web_consumer" : SOURCE;
  }

  private async validateProtectedSession(target: Resolved, visitor: string, session: AgentSession): Promise<void> {
    const live = await this.options.service.get(target.projectRoot, target.agentId);
    const expected = await this.options.service
      .entryRevision(target.projectRoot, target.agentId, "web_chat")
      .catch(() => Number.NaN);
    if (!live.definition?.enabled || !consumerSessionCurrent(session, live.agent.revision, expected)) {
      throw new ConsumerAccessError("identity.not_available");
    }
    await this.options.consumerAuthorization!.validateConversation(session.id, visitor, target.agentId, session.revision);
  }

  private async consumerSession(req: IncomingMessage, target: Resolved): Promise<string> {
    const auth = this.options.consumerAuthorization;
    if (!auth) throw new ConsumerAccessError("identity.setup_required");
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) throw new ConsumerAccessError("identity.verification_required");
    return (await auth.authenticate(header.slice(7), target.agentId)).sessionId;
  }

  private assertOrigin(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (!origin) return;
    let same = false;
    try {
      const url = new URL(origin);
      same = ["https:", "http:"].includes(url.protocol) && url.origin === origin && url.host === req.headers.host;
    } catch { same = false; }
    if (!same && !(this.options.allowedOrigins ?? []).includes(origin)) throw new WebChatError("web_chat.forbidden_origin");
  }

  /** Runs a request's work in the owner scope of the agent its slug names. */
  private as<T>(target: { owner: OwnerScope }, work: () => Promise<T>): Promise<T> {
    return runWithOwner(target.owner, work);
  }

  /**
   * The agent a slug names. Lookups go through a slug index of every served root, rebuilt at most once per
   * `RESOLVE_TTL_MS` unless this Host wrote an agent definition since (one rebuild at a time), so a burst of
   * requests, or of unknown slugs, reads the agent roots once.
   * An authenticated agent is read again from its own root on every request.
   */
  private async resolve(slug: string): Promise<Resolved> {
    if (!/^[a-z0-9]{16,32}$/.test(slug)) throw new WebChatError("web_chat.unavailable");
    const index = await this.slugIndex();
    const entry = index.slugs.get(slug);
    if (!entry) throw new WebChatError("web_chat.unavailable");
    // A root that could not be read may carry this very link unclaimed: serve it only when that root has the same
    // owner. A link its agent holds Host-wide is that agent's whatever an unread root carries.
    if (!index.held.has(slug)) {
      for (const owner of index.unreadOwners) if (owner !== entry.owner.id) throw new WebChatError("web_chat.unavailable");
    }
    let value = entry;
    if (entry.definition.web_chat.access === "authenticated") {
      const fresh = await this.as(entry, () => this.options.service.findWebChatAgent(entry.projectRoot, slug));
      if (!fresh || fresh.agentId !== entry.agentId) throw new WebChatError("web_chat.unavailable");
      value = { ...entry, definition: fresh.definition };
      const identityOwner = this.options.identityOwner;
      if (identityOwner && value.owner.id !== identityOwner.id) throw new ConsumerAccessError("identity.setup_required");
    }
    await this.as(value, () => this.assertPublication(value));
    return value;
  }

  private async slugIndex(): Promise<SlugIndex> {
    const index = this.index;
    // Reused for a second, unless this Host changed an agent definition since: edits on disk show within the second.
    if (index && this.now() - index.at < RESOLVE_TTL_MS && index.changes === this.definitionChanges()) return index;
    if (!index && this.rootsFailedAt !== undefined && this.now() - this.rootsFailedAt < RESOLVE_TTL_MS) {
      throw new WebChatError("web_chat.failed");
    }
    this.building ??= this.buildIndex().finally(() => {
      this.building = undefined;
    });
    return await this.building;
  }

  private definitionChanges(): number {
    return this.options.service.definitionChangeCount();
  }

  private async buildIndex(): Promise<SlugIndex> {
    const at = this.now();
    const changes = this.definitionChanges();
    const previous = this.index;
    let roots: Awaited<ReturnType<AgentRootsSource>>;
    try {
      roots = await this.options.roots();
    } catch (error) {
      this.options.logError?.(`public web chat could not list agent roots: ${error instanceof Error ? error.message : String(error)}`);
      // Keep serving the last index for another second rather than take every link down.
      if (previous) return (this.index = { ...previous, at });
      this.rootsFailedAt = at;
      throw new WebChatError("web_chat.failed");
    }
    this.rootsFailedAt = undefined;
    const rootClaims = new Map<string, RootClaims>();
    const unreadOwners = new Set<string>();
    for (const root of roots) {
      const rootKey = agentRootKey(root);
      if (rootClaims.has(rootKey)) continue;
      try {
        rootClaims.set(rootKey, await this.readRoot(root));
      } catch (error) {
        this.options.logError?.(`public web chat could not read an agent root: ${error instanceof Error ? error.message : String(error)}`);
        // Never publish an index without that root's links: reuse what it held last time, or treat its owner as unknown.
        const last = previous?.roots.get(rootKey);
        if (last) rootClaims.set(rootKey, last);
        else unreadOwners.add(root.owner.id);
      }
    }
    const carriers = new Map<string, Array<{ root: RootClaims; link: RootLink }>>();
    for (const claims of rootClaims.values()) {
      for (const [slug, link] of claims.slugs) {
        const list = carriers.get(slug) ?? [];
        list.push({ root: claims, link });
        carriers.set(slug, list);
      }
    }
    const slugs = new Map<string, Resolved | null>();
    const held = new Set<string>();
    for (const [slug, list] of carriers) {
      // The agent holding the Host-wide claim serves the link: the first to claim it.
      const holder = list.find((carrier) => carrier.link.held);
      if (holder) {
        slugs.set(slug, holder.link.target);
        held.add(slug);
        continue;
      }
      // A link from before claims were stored: claimed now when one agent alone carries it. Carried by agents in
      // several roots it names no one, so a visitor never reaches an agent its link was not made for.
      if (list.length === 1) {
        const { root, link } = list[0]!;
        const adopted = await this.as(root, () => this.options.service.adoptWebChatSlug(root.projectRoot, link.agentId, slug)).catch(() => false);
        slugs.set(slug, adopted ? link.target : null);
        if (adopted) held.add(slug);
        continue;
      }
      slugs.set(slug, null);
    }
    this.index = { at, changes, slugs, held, roots: rootClaims, unreadOwners };
    return this.index;
  }

  private async readRoot(root: { owner: OwnerScope; projectRoot: string }): Promise<RootClaims> {
    const claims = await this.as(root, () => this.options.service.webChatSlugClaims(root.projectRoot));
    const slugs = new Map<string, RootLink>();
    for (const claim of claims) {
      const slug = claim.definition.web_chat.slug!;
      const target = claim.servable
        ? { agentId: claim.agentId, definition: claim.definition, projectRoot: root.projectRoot, owner: root.owner }
        : null;
      const link = { agentId: claim.agentId, target, held: claim.held };
      // The holder of the claim keeps the link. Unclaimed, the first agent serving it keeps it, as before; a
      // switched-off or archived agent still holds its link, so no other agent can take it over.
      const existing = slugs.get(slug);
      if (!existing || link.held || (!existing.held && existing.target === null && target)) slugs.set(slug, link);
    }
    return { owner: root.owner, projectRoot: root.projectRoot, slugs };
  }

  private async assertPublication(target: Resolved): Promise<void> {
    await assertConsumerWebChatPublication(target.definition, {
      hasConsumerAuthorization: Boolean(this.options.consumerAuthorization),
      loadSubAgent: async (id) => {
        try { return (await this.options.service.get(target.projectRoot, id)).definition; } catch { return null; }
      },
    });
  }

  /** Sandbox origins for an agent that may draw HTML. Loopback ones only help a visitor on this machine. */
  private sandboxOriginsForAgent(definition: AgentDefinition, req: IncomingMessage): string[] | undefined {
    const drawsHtml = definition.ui.present && definition.ui.kinds.includes("live.html");
    const visitorsGetTools = definition.web_chat.public_tools || definition.web_chat.access === "authenticated";
    const visitorsSeeHtml = definition.ui.persistence !== "artifacts" || visitorsGetTools;
    // An agent that publishes artifacts with save_artifact may publish live HTML even without ui.present.
    const publishesArtifacts = visitorsGetTools && grantedStageflowTools(definition.tools.stageflow).includes("save_artifact");
    if (!((drawsHtml && visitorsSeeHtml) || publishesArtifacts)) return undefined;
    const localVisitor = isLoopbackName(hostOf(`http://${req.headers.host ?? ""}`));
    const origins = (this.options.sandboxOrigins?.() ?? []).filter((origin) => localVisitor || !isLoopbackName(hostOf(origin)));
    return origins.length > 0 ? origins : undefined;
  }

  private visitorOf(req: IncomingMessage): string {
    const raw = req.headers["x-visitor-id"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value || !VISITOR_ID.test(value)) throw new WebChatError("web_chat.invalid");
    return value;
  }

  /** Messages and new conversations have their own budgets (`kind`); thread creation gets twice the message limit. */
  private throttle(visitor: string, req: IncomingMessage, target: Resolved, kind: "message" | "thread"): void {
    const limit = target.definition.web_chat.rate_limit_per_minute * (kind === "thread" ? 2 : 1);
    const now = this.now();
    // Budgets belong to the agent: its owner, root, id and link.
    const agent = `${target.owner?.id ?? ""}:${agentProjectKey(target.projectRoot)}:${target.agentId}:${target.definition.web_chat.slug ?? ""}`;
    const perVisitor = this.limiter.take(`${kind}:v:${agent}:${visitor}`, limit, now);
    if (!perVisitor.ok) throw new WebChatError("web_chat.rate_limited", perVisitor.retryAfterSec);
    const address = req.socket.remoteAddress ?? "unknown";
    const perAddress = this.limiter.take(`${kind}:ip:${agent}:${address}`, limit * 3, now);
    if (!perAddress.ok) throw new WebChatError("web_chat.rate_limited", perAddress.retryAfterSec);
  }

  private applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    res.setHeader("Vary", "Origin");
    res.setHeader("Cache-Control", "no-store");
    if (!origin) return;
    // `Origin: null` (sandboxed frames, file pages) and malformed values are not same-origin and get no CORS headers.
    let sameOrigin = false;
    try {
      sameOrigin = req.headers.host !== undefined && new URL(origin).host === req.headers.host;
    } catch {
      sameOrigin = false;
    }
    if (sameOrigin || (this.options.allowedOrigins ?? []).includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-visitor-id, authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
    }
  }

  private json(res: ServerResponse, status: number, body: unknown): boolean {
    if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
    return true;
  }
}

function oidcCookie(slug: string, value: string, maxAge: number): string {
  return `sf_oidc=${value}; HttpOnly; Secure; SameSite=Lax; Path=/api/public/chat/${slug}/oidc; Max-Age=${maxAge}`;
}

const STEP_UP_PAGES = {
  completed: { title: "You're signed in", body: "Go back to your conversation and send your question again." },
  mismatch: { title: "That's a different account", body: "You signed in with an account that doesn't match this conversation. Open the link again and sign in with the account you contacted us from." },
  expired: { title: "This link has expired", body: "Sign-in links work once, for ten minutes. Ask your question again in your conversation to get a new link." },
  failed: { title: "We couldn't sign you in", body: "Open the link again to try once more, or ask in your conversation for a new link." },
  unavailable: { title: "Sign-in isn't available", body: "This link can't be used right now. Reply in your conversation and we'll help another way." },
  busy: { title: "Please try again shortly", body: "Sign-in is busy right now. Open the link again in a minute." },
} as const;

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function page(res: ServerResponse, status: number, content: { title: string; body: string }): boolean {
  const title = escapeHtml(content.title);
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>`
    + "<style>body{margin:0;font:16px/1.5 system-ui,-apple-system,sans-serif;background:#f6f6f4;color:#1f1f1d;display:flex;min-height:100vh;align-items:center;justify-content:center}"
    + "main{max-width:420px;margin:16px;padding:32px;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#55554f}"
    + "@media (prefers-color-scheme:dark){body{background:#161615;color:#ededea}main{background:#222220;box-shadow:none}p{color:#b4b4ae}}</style></head>"
    + `<body><main><h1>${title}</h1><p>${escapeHtml(content.body)}</p></main></body></html>`);
  return true;
}

function stepUpCookie(slug: string, value: string, maxAge: number): string {
  return `sf_step_up=${value}; HttpOnly; Secure; SameSite=Lax; Path=/api/public/chat/${slug}; Max-Age=${maxAge}`;
}

function readStepUpCookie(req: IncomingMessage): string | undefined {
  const value = readCookie(req, "sf_step_up");
  return value && value.length >= 16 ? value : undefined;
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return undefined;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyError && error.reason === "too_large") throw new WebChatError("web_chat.message_too_long");
    throw new WebChatError("web_chat.invalid");
  }
}
