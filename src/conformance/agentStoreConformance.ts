import { describe, expect, it } from "vitest";
import type { AgentApproval, AgentDelivery, AgentSession, AgentSpan, AgentTurn } from "../agents/store.js";
import type { AgentStorePort, AppendRevisionInput } from "../agents/storePort.js";
import { agentDefinitionSchema } from "../config/loadAgent.js";
import { LOCAL_OWNER, ownerScope } from "../owner/ownerScope.js";

const OTHER = ownerScope("other");
const NOW = "2026-10-15T12:00:00.000Z";
const LATER = "2026-12-01T00:00:00.000Z";
const PROJECT = "p";

const definition = agentDefinitionSchema.parse({ id: "helper", name: "Helper", instructions: "Help." });

const revisionInput = (now: string): AppendRevisionInput => ({
  definition,
  yaml: "id: helper\n",
  source: "file",
  fileHash: "hash-1",
  now,
});

function session(id: string, title: string, extra: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    agentId: "helper",
    revision: 1,
    backend: "pi",
    status: "open",
    source: "console",
    sourceRef: null,
    threadKey: null,
    title,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function approval(id: string, sessionId: string, extra: Partial<AgentApproval> = {}): AgentApproval {
  return {
    id,
    sessionId,
    turnId: null,
    tool: "slack.post_message",
    payload: {},
    payloadHash: "h",
    status: "pending",
    createdAt: NOW,
    expiresAt: "2026-10-15T12:30:00.000Z",
    decidedAt: null,
    actor: null,
    ...extra,
  };
}

function turn(id: string, sessionId: string, extra: Partial<AgentTurn> = {}): Omit<AgentTurn, "seq"> {
  return {
    id,
    sessionId,
    revision: 1,
    traceId: "trace",
    status: "running",
    errorCode: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    startedAt: NOW,
    endedAt: null,
    ...extra,
  };
}

function span(id: string, turnId: string): AgentSpan {
  return {
    id,
    turnId,
    parentSpanId: null,
    name: "model",
    kind: "llm",
    status: "ok",
    startedAt: NOW,
    endedAt: null,
    durationMs: null,
    inputTokens: null,
    outputTokens: null,
    attributes: {},
    inputText: null,
    outputText: null,
  };
}

function delivery(turnId: string, sessionId: string, extra: Partial<AgentDelivery> = {}): AgentDelivery {
  return {
    turnId,
    sessionId,
    connectionId: "conn",
    provider: "slack",
    replyTo: "U1",
    text: "hi",
    state: "pending",
    attempts: 0,
    errorCode: null,
    errorMessage: null,
    retryable: false,
    nextAttemptAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

/** Shared behaviour every `AgentStorePort` implementation must have. */
export function defineAgentStoreConformance(name: string, create: () => Promise<AgentStorePort> | AgentStorePort): void {
  describe(`AgentStore conformance: ${name}`, () => {
    it("allows at most one pending approval per session", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      const pending = approval("appr_1", "ses_1");
      await store.insertApproval(LOCAL_OWNER, pending);
      await expect(store.insertApproval(LOCAL_OWNER, { ...pending, id: "appr_2" })).rejects.toThrow(/UNIQUE/);
    });

    it("treats % and _ in a session search literally", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "100% done"));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_2", "1000 done"));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_3", "a_b"));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_4", "axb"));
      const percent = await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 10, search: "100%" });
      expect(percent.sessions.map((row) => row.id)).toEqual(["ses_1"]);
      const underscore = await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 10, search: "a_b" });
      expect(underscore.sessions.map((row) => row.id)).toEqual(["ses_3"]);
    });

    it("numbers messages and turns per session", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_2", "t"));
      const base = { turnId: null, role: "user" as const, author: null, text: "x", createdAt: NOW };
      await store.appendMessage(LOCAL_OWNER, { ...base, id: "m1", sessionId: "ses_1" });
      await store.appendMessage(LOCAL_OWNER, { ...base, id: "m2", sessionId: "ses_2" });
      expect((await store.appendMessage(LOCAL_OWNER, { ...base, id: "m3", sessionId: "ses_1" })).seq).toBe(2);
      expect((await store.listMessages(LOCAL_OWNER, "ses_2")).map((message) => message.seq)).toEqual([1]);
      await store.insertTurn(LOCAL_OWNER, turn("t1", "ses_1"));
      await store.insertTurn(LOCAL_OWNER, turn("t2", "ses_2"));
      expect((await store.insertTurn(LOCAL_OWNER, turn("t3", "ses_1"))).seq).toBe(2);
      expect((await store.listTurns(LOCAL_OWNER, "ses_2")).map((row) => row.seq)).toEqual([1]);
    });

    it("keeps a failed turn's reason beside its code, and none for a turn that gave none", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.insertTurn(LOCAL_OWNER, turn("t1", "ses_1"));
      await store.insertTurn(LOCAL_OWNER, turn("t2", "ses_1"));
      const finished = { inputTokens: null, outputTokens: null, costUsd: null, endedAt: NOW };
      await store.finishTurn(LOCAL_OWNER, "t1", { ...finished, status: "failed", errorCode: "agent.backend_unavailable", errorMessage: "The model call failed: refused" });
      await store.finishTurn(LOCAL_OWNER, "t2", { ...finished, status: "succeeded", errorCode: null });
      expect(await store.getTurn(LOCAL_OWNER, "t1")).toMatchObject({ status: "failed", errorCode: "agent.backend_unavailable", errorMessage: "The model call failed: refused" });
      expect((await store.getTurn(LOCAL_OWNER, "t2"))?.errorMessage ?? null).toBeNull();
    });

    it("pages sessions by updated time then session id", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_a", "a", { updatedAt: "2026-10-15T12:00:00.000Z" }));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_b", "b", { updatedAt: "2026-10-15T12:00:00.000Z" }));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_c", "c", { updatedAt: "2026-10-15T13:00:00.000Z" }));
      const first = await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 2 });
      expect(first.sessions.map((row) => row.id)).toEqual(["ses_c", "ses_b"]);
      expect(first.nextCursor).toBeTypeOf("string");
      const second = await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 2, cursor: first.nextCursor! });
      expect(second.sessions.map((row) => row.id)).toEqual(["ses_a"]);
      expect(second.nextCursor).toBeNull();
    });

    it("rolls startTurn back when the user message id is already stored", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.appendMessage(LOCAL_OWNER, {
        id: "msg_1",
        sessionId: "ses_1",
        turnId: null,
        role: "user",
        author: null,
        text: "earlier",
        createdAt: NOW,
      });
      await expect(
        store.startTurn(LOCAL_OWNER, {
          sessionId: "ses_1",
          now: "2026-10-15T12:05:00.000Z",
          text: "hi",
          author: null,
          messageId: "msg_1",
          turnId: "turn_new",
          traceId: "trace",
          revision: 1,
          allowCarriedHistory: true,
          carryLimit: 4,
          title: "from turn",
        }),
      ).rejects.toThrow(/UNIQUE/);
      expect(await store.getTurn(LOCAL_OWNER, "turn_new")).toBeUndefined();
      expect(await store.listTurns(LOCAL_OWNER, "ses_1")).toEqual([]);
      const after = await store.getSession(LOCAL_OWNER, "ses_1");
      expect(after?.status).toBe("open");
      expect(after?.title).toBe("t");
      expect((await store.listMessages(LOCAL_OWNER, "ses_1")).map((message) => message.id)).toEqual(["msg_1"]);
    });

    it("rolls adoptThreadSession back when the new session id already exists", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_prev", "old", { threadKey: "thread-1" }));
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_taken", "taken"));
      await expect(
        store.adoptThreadSession(
          LOCAL_OWNER,
          PROJECT,
          "ses_prev",
          session("ses_taken", "new", { threadKey: "thread-2" }),
          LATER,
        ),
      ).rejects.toThrow(/UNIQUE/);
      expect((await store.getSession(LOCAL_OWNER, "ses_prev"))?.threadKey).toBe("thread-1");
    });

    it("rolls recordApprovalWait back when the approval id already exists", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.insertApproval(LOCAL_OWNER, approval("appr_1", "ses_1"));
      await expect(store.recordApprovalWait(LOCAL_OWNER, approval("appr_1", "ses_1"))).rejects.toThrow(/UNIQUE/);
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.status).toBe("open");
    });

    it("starts a turn, resumes it, and carries history without copying it into the new transcript", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_old", "old"));
      await store.appendMessage(LOCAL_OWNER, {
        id: "old_1",
        sessionId: "ses_old",
        turnId: null,
        role: "user",
        author: null,
        text: "earlier",
        createdAt: NOW,
      });
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t", { rolledFromSessionId: "ses_old" }));
      const started = await store.startTurn(LOCAL_OWNER, {
        sessionId: "ses_1",
        now: LATER,
        text: "hi",
        author: "op",
        messageId: "msg_new",
        turnId: "turn_1",
        traceId: "trace-1",
        revision: 1,
        allowCarriedHistory: true,
        carryLimit: 6,
        title: "Hello",
      });
      expect(started.turn).toMatchObject({ id: "turn_1", status: "running", seq: 1 });
      expect(started.userMessage).toMatchObject({ id: "msg_new", text: "hi", turnId: "turn_1" });
      expect(started.history.map((message) => message.id)).toEqual(["old_1"]);
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.status).toBe("running");
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.title).toBe("Hello");
      expect((await store.listMessages(LOCAL_OWNER, "ses_1")).map((message) => message.id)).toEqual(["msg_new"]);

      const resumed = await store.startTurn(LOCAL_OWNER, {
        sessionId: "ses_1",
        now: LATER,
        resumeTurnId: "turn_1",
        text: "ignored",
        author: null,
        messageId: "msg_unused",
        turnId: "turn_unused",
        traceId: "trace-2",
        revision: 1,
        allowCarriedHistory: false,
        carryLimit: 6,
        title: null,
      });
      expect(resumed.turn.id).toBe("turn_1");
      expect(resumed.userMessage.id).toBe("msg_new");
      expect(await store.getTurn(LOCAL_OWNER, "turn_unused")).toBeUndefined();
      expect((await store.listMessages(LOCAL_OWNER, "ses_1")).map((message) => message.id)).toEqual(["msg_new"]);
    });

    it("pauses a running turn for approval and resumes it", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.startTurn(LOCAL_OWNER, {
        sessionId: "ses_1",
        now: NOW,
        text: "hi",
        author: null,
        messageId: "msg_1",
        turnId: "turn_1",
        traceId: "trace",
        revision: 1,
        allowCarriedHistory: false,
        carryLimit: 0,
        title: null,
      });
      await store.pauseTurnForApproval(LOCAL_OWNER, "turn_1", "ses_1", LATER);
      expect((await store.getTurn(LOCAL_OWNER, "turn_1"))?.status).toBe("waiting");
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.status).toBe("waiting");
      await store.resumeTurnAfterApproval(LOCAL_OWNER, "turn_1", "ses_1", LATER);
      expect((await store.getTurn(LOCAL_OWNER, "turn_1"))?.status).toBe("running");
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.status).toBe("running");
    });

    it("finishes a turn with its reply, score, and closed approval together", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.startTurn(LOCAL_OWNER, {
        sessionId: "ses_1",
        now: NOW,
        text: "hi",
        author: null,
        messageId: "msg_user",
        turnId: "turn_1",
        traceId: "trace",
        revision: 1,
        allowCarriedHistory: false,
        carryLimit: 0,
        title: null,
      });
      await store.insertApproval(LOCAL_OWNER, approval("appr_1", "ses_1", { turnId: "turn_1" }));
      const closed = await store.commitTurnFinish(LOCAL_OWNER, {
        turnId: "turn_1",
        sessionId: "ses_1",
        now: LATER,
        assistant: { id: "msg_assistant", author: "agent", text: "reply", createdAt: LATER },
        outcome: {
          status: "succeeded",
          errorCode: null,
          inputTokens: 3,
          outputTokens: 4,
          costUsd: 0.01,
          endedAt: LATER,
        },
        evalScores: [{ metric: "groundedness", score: 1 }],
        sessionStatus: "open",
      });
      expect(closed).toEqual(["appr_1"]);
      expect((await store.listMessages(LOCAL_OWNER, "ses_1")).map((message) => message.text)).toEqual(["hi", "reply"]);
      expect(await store.getTurn(LOCAL_OWNER, "turn_1")).toMatchObject({ status: "succeeded", costUsd: 0.01 });
      expect((await store.getApproval(LOCAL_OWNER, "appr_1"))?.status).toBe("expired");
      expect(await store.listEvalScores(LOCAL_OWNER, "ses_1")).toEqual([
        { turnId: "turn_1", metric: "groundedness", score: 1, recordedAt: LATER },
      ]);
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.status).toBe("open");
    });

    it("records an approval decision and the executed payload together", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.insertApproval(LOCAL_OWNER, approval("appr_1", "ses_1", { payloadHash: "payload" }));
      await store.commitApprovalDecision(LOCAL_OWNER, {
        approvalId: "appr_1",
        sessionId: "ses_1",
        payloadHash: "payload",
        status: "approved",
        decidedAt: LATER,
        actor: { kind: "operator" },
        markExecuted: true,
      });
      expect(await store.getApproval(LOCAL_OWNER, "appr_1")).toMatchObject({ status: "approved", decidedAt: LATER });
      expect(await store.hasExecutedPayload(LOCAL_OWNER, "ses_1", "payload")).toBe(true);
      expect((await store.getSession(LOCAL_OWNER, "ses_1"))?.status).toBe("open");
    });

    it("lets one claim take a pending delivery and an outbound send", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_1", "t"));
      await store.insertTurn(LOCAL_OWNER, turn("turn_1", "ses_1"));
      await store.insertDelivery(LOCAL_OWNER, delivery("turn_1", "ses_1"));
      const claimed = await store.claimDelivery(LOCAL_OWNER, "turn_1", ["pending"], LATER);
      expect(claimed).toMatchObject({ state: "sending", attempts: 1 });
      expect(await store.claimDelivery(LOCAL_OWNER, "turn_1", ["pending"], LATER)).toBeUndefined();

      const claims = await Promise.all([
        store.claimOutbound(LOCAL_OWNER, "ses_1", "op-1", LATER),
        store.claimOutbound(LOCAL_OWNER, "ses_1", "op-1", LATER),
      ]);
      expect(claims.filter((claim) => claim === "claimed")).toHaveLength(1);
      expect(claims).toContain("unknown");
      expect(await store.getOutboundState(LOCAL_OWNER, "ses_1", "op-1")).toBe("unknown");
    });

    it("holds a web chat slug for its first claimant, across owners, until that agent releases it", async () => {
      const store = await create();
      const first = { slug: "s-one", owner: LOCAL_OWNER, projectKey: PROJECT, agentId: "helper", claimedAt: NOW };
      expect(await store.getWebChatSlugClaim("s-one")).toBeUndefined();
      expect(await store.claimWebChatSlug(first)).toEqual(first);
      // Another owner, and another agent of the same owner, both lose to the first claim.
      const rivals = await Promise.all([
        store.claimWebChatSlug({ ...first, owner: OTHER, agentId: "copy", claimedAt: LATER }),
        store.claimWebChatSlug({ ...first, agentId: "other_agent", claimedAt: LATER }),
      ]);
      for (const held of rivals) expect(held).toEqual(first);
      expect(await store.claimWebChatSlug({ ...first, claimedAt: LATER })).toEqual(first);
      // Only the holder can release it.
      await store.releaseWebChatSlug(OTHER, PROJECT, "helper", "s-one");
      await store.releaseWebChatSlug(LOCAL_OWNER, PROJECT, "copy", "s-one");
      expect(await store.getWebChatSlugClaim("s-one")).toEqual(first);
      await store.releaseWebChatSlug(LOCAL_OWNER, PROJECT, "helper", "s-one");
      expect(await store.getWebChatSlugClaim("s-one")).toBeUndefined();
      const next = { ...first, owner: OTHER, agentId: "copy", claimedAt: LATER };
      expect(await store.claimWebChatSlug(next)).toEqual(next);

      const concurrent = await Promise.all(
        ["a", "b", "c"].map((agentId) => store.claimWebChatSlug({ slug: "s-race", owner: LOCAL_OWNER, projectKey: PROJECT, agentId, claimedAt: NOW })),
      );
      expect(new Set(concurrent.map((held) => held.agentId)).size).toBe(1);
    });

    it("hides eval sessions from list and stats until asked, and deletes only those", async () => {
      const store = await create();
      await store.insertSession(LOCAL_OWNER, PROJECT, session("ses_live", "live"));
      await store.insertSession(
        LOCAL_OWNER,
        PROJECT,
        session("ses_eval", "hidden", { source: "eval", sourceRef: "run-1" }),
      );
      const hidden = await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 10 });
      expect(hidden.sessions.map((row) => row.id)).toEqual(["ses_live"]);
      const shown = await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 10, includeEval: true });
      expect(shown.sessions.map((row) => row.id)).toEqual(["ses_live", "ses_eval"]);
      expect((await store.sessionStats(LOCAL_OWNER, PROJECT, "helper", "2026-01-01T00:00:00.000Z")).total).toBe(1);
      expect((await store.sessionStats(LOCAL_OWNER, PROJECT, "helper", "2026-01-01T00:00:00.000Z", true)).total).toBe(2);

      await store.appendMessage(LOCAL_OWNER, {
        id: "msg_eval",
        sessionId: "ses_eval",
        turnId: "turn_eval",
        role: "user",
        author: null,
        text: "case",
        createdAt: NOW,
      });
      await store.insertTurn(LOCAL_OWNER, turn("turn_eval", "ses_eval"));
      await store.insertSpan(LOCAL_OWNER, span("span_eval", "turn_eval"));
      await store.recordEvalScore(LOCAL_OWNER, { turnId: "turn_eval", metric: "groundedness", score: 1, recordedAt: NOW });
      await store.insertApproval(LOCAL_OWNER, approval("appr_eval", "ses_eval"));
      await store.insertDelivery(LOCAL_OWNER, delivery("turn_eval", "ses_eval"));
      await store.markPayloadExecuted(LOCAL_OWNER, "ses_eval", "payload", NOW);
      await store.setOutboundState(LOCAL_OWNER, "ses_eval", "op", "unknown", NOW);
      await store.deleteSessions(LOCAL_OWNER, ["ses_live", "ses_eval"]);

      expect(await store.getSession(LOCAL_OWNER, "ses_live")).toBeDefined();
      expect(await store.getSession(LOCAL_OWNER, "ses_eval")).toBeUndefined();
      expect(await store.listMessages(LOCAL_OWNER, "ses_eval")).toEqual([]);
      expect(await store.listTurns(LOCAL_OWNER, "ses_eval")).toEqual([]);
      expect(await store.listSpansForSession(LOCAL_OWNER, "ses_eval")).toEqual([]);
      expect(await store.listEvalScores(LOCAL_OWNER, "ses_eval")).toEqual([]);
      expect(await store.listApprovals(LOCAL_OWNER, "ses_eval")).toEqual([]);
      expect(await store.listDeliveries(LOCAL_OWNER, "ses_eval")).toEqual([]);
      expect(await store.hasExecutedPayload(LOCAL_OWNER, "ses_eval", "payload")).toBe(false);
      expect(await store.getOutboundState(LOCAL_OWNER, "ses_eval", "op")).toBeUndefined();
    });

    it("keeps one owner's rows invisible and unchanged to another owner", async () => {
      const store = await create();
      await store.recordInvalidNewDefinition(
        LOCAL_OWNER,
        PROJECT,
        "draft",
        "draft-hash",
        [{ path: "instructions", code: "invalid", message: "broken" }],
        NOW,
      );
      expect(await store.appendRevision(LOCAL_OWNER, PROJECT, revisionInput(NOW))).toBe(1);
      await store.insertSession(
        LOCAL_OWNER,
        PROJECT,
        session("ses_console", "console", {
          status: "running",
          sourceRef: "user-1",
          threadKey: "th-1",
          updatedAt: "2026-10-15T12:00:00.000Z",
        }),
      );
      await store.insertSession(
        LOCAL_OWNER,
        PROJECT,
        session("ses_eval", "eval", {
          source: "eval",
          sourceRef: "run-1",
          updatedAt: "2026-10-15T12:01:00.000Z",
          createdAt: "2026-10-15T12:01:00.000Z",
        }),
      );
      await store.insertSession(
        LOCAL_OWNER,
        PROJECT,
        session("ses_child", "child", {
          source: "eval",
          sourceRef: "ses_console",
          updatedAt: "2026-10-15T12:02:00.000Z",
          createdAt: "2026-10-15T12:02:00.000Z",
        }),
      );
      await store.appendMessage(LOCAL_OWNER, {
        id: "msg_1",
        sessionId: "ses_console",
        turnId: "turn_1",
        role: "user",
        author: null,
        text: "hello",
        createdAt: NOW,
      });
      await store.insertTurn(
        LOCAL_OWNER,
        turn("turn_1", "ses_console", { inputTokens: 5, outputTokens: 7, costUsd: 2 }),
      );
      await store.insertSpan(LOCAL_OWNER, span("span_1", "turn_1"));
      await store.recordEvalScore(LOCAL_OWNER, { turnId: "turn_1", metric: "groundedness", score: 1, recordedAt: NOW });
      await store.insertApproval(LOCAL_OWNER, approval("appr_live", "ses_console", { turnId: "turn_1", payloadHash: "payload" }));
      await store.insertApproval(
        LOCAL_OWNER,
        approval("appr_eval", "ses_eval", { createdAt: "2026-10-15T12:01:00.000Z", payloadHash: "eval-payload" }),
      );
      await store.insertDelivery(
        LOCAL_OWNER,
        delivery("turn_1", "ses_console", {
          state: "failed",
          attempts: 1,
          errorCode: "timeout",
          errorMessage: "timed out",
          retryable: true,
          nextAttemptAt: NOW,
        }),
      );
      await store.markPayloadExecuted(LOCAL_OWNER, "ses_console", "payload", NOW);
      await store.setOutboundState(LOCAL_OWNER, "ses_console", "op", "unknown", NOW);
      await store.setScheduleNextRun(LOCAL_OWNER, PROJECT, "helper", "2026-10-16T00:00:00.000Z");

      expect((await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 10 })).sessions.map((row) => row.id)).toEqual([
        "ses_console",
      ]);
      expect(
        (await store.listSessions(LOCAL_OWNER, PROJECT, "helper", { limit: 10, includeEval: true })).sessions.map((row) => row.id),
      ).toEqual(["ses_child", "ses_eval", "ses_console"]);
      expect((await store.listPendingApprovals(LOCAL_OWNER, PROJECT)).map((row) => row.id)).toEqual(["appr_live"]);
      expect((await store.listPendingApprovals(LOCAL_OWNER, PROJECT, true)).map((row) => row.id)).toEqual([
        "appr_live",
        "appr_eval",
      ]);
      expect((await store.listSessionsForRef(LOCAL_OWNER, PROJECT, "helper", "eval", "run-1", 10)).map((row) => row.id)).toEqual([]);
      expect(
        (await store.listSessionsForRef(LOCAL_OWNER, PROJECT, "helper", "eval", "run-1", 10, true)).map((row) => row.id),
      ).toEqual(["ses_eval"]);
      expect((await store.listEvalRootSessions(LOCAL_OWNER)).map((row) => row.id)).toEqual(["ses_eval"]);
      expect((await store.listChildSessions(LOCAL_OWNER, "ses_console")).map((row) => row.id)).toEqual(["ses_child"]);
      expect((await store.sessionIdsOf(LOCAL_OWNER, PROJECT, "helper")).sort()).toEqual(["ses_child", "ses_console", "ses_eval"]);
      expect((await store.findSessionByThread(LOCAL_OWNER, PROJECT, "helper", "th-1"))?.id).toBe("ses_console");

      expect(await store.listDefinitions(OTHER, PROJECT)).toEqual([]);
      expect(await store.getDefinition(OTHER, PROJECT, "helper")).toBeUndefined();
      expect(await store.getDefinition(OTHER, PROJECT, "draft")).toBeUndefined();
      expect(await store.listRevisions(OTHER, PROJECT, "helper")).toEqual([]);
      expect(await store.getRevision(OTHER, PROJECT, "helper", 1)).toBeUndefined();
      expect(await store.getSession(OTHER, "ses_console")).toBeUndefined();
      expect(await store.findSessionByThread(OTHER, PROJECT, "helper", "th-1")).toBeUndefined();
      expect((await store.listSessions(OTHER, PROJECT, "helper", { limit: 10, includeEval: true })).sessions).toEqual([]);
      expect(await store.listSessionsForRef(OTHER, PROJECT, "helper", "console", "user-1", 10, true)).toEqual([]);
      expect(await store.sessionStats(OTHER, PROJECT, undefined, "2020-01-01T00:00:00.000Z", true)).toEqual({
        total: 0,
        active: 0,
        waiting: 0,
        last7Days: 0,
        lastActivityAt: null,
        turnsFinished7d: 0,
        turnsSucceeded7d: 0,
        cost7d: null,
        costTotal: null,
      });
      expect(await store.listChildSessions(OTHER, "ses_console")).toEqual([]);
      expect(await store.listEvalRootSessions(OTHER, { sourceRefs: ["run-1"] })).toEqual([]);
      expect(await store.sessionIdsOf(OTHER, PROJECT, "helper")).toEqual([]);
      expect(await store.listMessages(OTHER, "ses_console")).toEqual([]);
      expect(await store.getTurn(OTHER, "turn_1")).toBeUndefined();
      expect(await store.listTurns(OTHER, "ses_console")).toEqual([]);
      expect(await store.interruptedTurnIds(OTHER)).toEqual([]);
      expect(await store.getDelivery(OTHER, "turn_1")).toBeUndefined();
      expect(await store.listDeliveries(OTHER, "ses_console")).toEqual([]);
      expect(await store.dueDeliveries(OTHER, LATER)).toEqual([]);
      expect(await store.latestUndelivered(OTHER, "helper", PROJECT)).toBeUndefined();
      expect(await store.listSpansForTurn(OTHER, "turn_1")).toEqual([]);
      expect(await store.listSpansForSession(OTHER, "ses_console")).toEqual([]);
      expect(await store.listEvalScores(OTHER, "ses_console")).toEqual([]);
      expect(await store.getPendingApproval(OTHER, "ses_console")).toBeUndefined();
      expect(await store.findApprovalByPayload(OTHER, "ses_console", "payload")).toBeUndefined();
      expect(await store.listApprovals(OTHER, "ses_console")).toEqual([]);
      expect(await store.listPendingApprovals(OTHER, PROJECT, true)).toEqual([]);
      expect(await store.getApproval(OTHER, "appr_live")).toBeUndefined();
      expect(await store.hasExecutedPayload(OTHER, "ses_console", "payload")).toBe(false);
      expect(await store.getOutboundState(OTHER, "ses_console", "op")).toBeUndefined();
      expect(await store.getScheduleNextRun(OTHER, PROJECT, "helper")).toBeUndefined();

      const before = {
        definitions: await store.listDefinitions(LOCAL_OWNER, PROJECT),
        revision: await store.getRevision(LOCAL_OWNER, PROJECT, "helper", 1),
        sessions: await store.listSessions(LOCAL_OWNER, PROJECT, undefined, { limit: 20, includeEval: true }),
        console: await store.getSession(LOCAL_OWNER, "ses_console"),
        messages: await store.listMessages(LOCAL_OWNER, "ses_console"),
        turns: await store.listTurns(LOCAL_OWNER, "ses_console"),
        spans: await store.listSpansForSession(LOCAL_OWNER, "ses_console"),
        scores: await store.listEvalScores(LOCAL_OWNER, "ses_console"),
        approvals: await store.listApprovals(LOCAL_OWNER, "ses_console"),
        pending: await store.listPendingApprovals(LOCAL_OWNER, PROJECT, true),
        deliveries: await store.listDeliveries(LOCAL_OWNER, "ses_console"),
        executed: await store.hasExecutedPayload(LOCAL_OWNER, "ses_console", "payload"),
        outbound: await store.getOutboundState(LOCAL_OWNER, "ses_console", "op"),
        schedule: await store.getScheduleNextRun(LOCAL_OWNER, PROJECT, "helper"),
        roots: await store.listEvalRootSessions(LOCAL_OWNER),
        children: await store.listChildSessions(LOCAL_OWNER, "ses_console"),
        stats: await store.sessionStats(LOCAL_OWNER, PROJECT, undefined, "2020-01-01T00:00:00.000Z", true),
      };
      expect(before.stats).toEqual({
        total: 3,
        active: 1,
        waiting: 0,
        last7Days: 3,
        lastActivityAt: "2026-10-15T12:02:00.000Z",
        turnsFinished7d: 0,
        turnsSucceeded7d: 0,
        cost7d: 2,
        costTotal: 2,
      });
      expect(before.sessions.sessions.find((row) => row.id === "ses_console")).toMatchObject({
        turnCount: 1,
        inputTokens: 5,
        outputTokens: 7,
        costUsd: 2,
        lastTurnStatus: "running",
      });

      await store.updateDefinitionState(OTHER, PROJECT, "helper", { archived: true, fileHash: "nope", issues: [] }, LATER);
      await store.updateSession(OTHER, "ses_console", { status: "closed", title: "hacked", backend: "claude" }, LATER);
      await store.clearSessionThread(OTHER, "ses_console", LATER);
      await store.deleteSessions(OTHER, ["ses_console", "ses_eval", "ses_child"]);
      await store.finishTurn(OTHER, "turn_1", {
        status: "failed",
        errorCode: "nope",
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 9,
        endedAt: LATER,
      });
      await store.setTurnOutcome(OTHER, "turn_1", "cancelled", "nope");
      await store.setTurnStatus(OTHER, "turn_1", "waiting");
      await store.moveMessageToTurn(OTHER, "msg_1", "turn_other");
      await store.updateDelivery(
        OTHER,
        "turn_1",
        { state: "delivered", attempts: 9, errorCode: null, errorMessage: null, retryable: false, nextAttemptAt: null },
        LATER,
      );
      expect(await store.claimDelivery(OTHER, "turn_1", ["failed", "pending", "sending"], LATER, { dueRetry: true })).toBeUndefined();
      await store.decideApproval(OTHER, "appr_live", { status: "denied", decidedAt: LATER, actor: { kind: "operator" } });
      expect(await store.expireApprovals(OTHER, "2099-01-01T00:00:00.000Z")).toEqual([]);
      expect(await store.closePendingApprovalsOfTurn(OTHER, "turn_1", LATER)).toEqual([]);
      expect(await store.failInterruptedTurns(OTHER, LATER)).toBe(0);
      expect(await store.settleInterruptedDeliveries(OTHER, LATER)).toEqual([]);
      await store.setScheduleNextRun(OTHER, PROJECT, "helper", "2099-01-01T00:00:00.000Z");

      expect({
        definitions: await store.listDefinitions(LOCAL_OWNER, PROJECT),
        revision: await store.getRevision(LOCAL_OWNER, PROJECT, "helper", 1),
        sessions: await store.listSessions(LOCAL_OWNER, PROJECT, undefined, { limit: 20, includeEval: true }),
        console: await store.getSession(LOCAL_OWNER, "ses_console"),
        messages: await store.listMessages(LOCAL_OWNER, "ses_console"),
        turns: await store.listTurns(LOCAL_OWNER, "ses_console"),
        spans: await store.listSpansForSession(LOCAL_OWNER, "ses_console"),
        scores: await store.listEvalScores(LOCAL_OWNER, "ses_console"),
        approvals: await store.listApprovals(LOCAL_OWNER, "ses_console"),
        pending: await store.listPendingApprovals(LOCAL_OWNER, PROJECT, true),
        deliveries: await store.listDeliveries(LOCAL_OWNER, "ses_console"),
        executed: await store.hasExecutedPayload(LOCAL_OWNER, "ses_console", "payload"),
        outbound: await store.getOutboundState(LOCAL_OWNER, "ses_console", "op"),
        schedule: await store.getScheduleNextRun(LOCAL_OWNER, PROJECT, "helper"),
        roots: await store.listEvalRootSessions(LOCAL_OWNER),
        children: await store.listChildSessions(LOCAL_OWNER, "ses_console"),
        stats: await store.sessionStats(LOCAL_OWNER, PROJECT, undefined, "2020-01-01T00:00:00.000Z", true),
      }).toEqual(before);
      expect(await store.getScheduleNextRun(OTHER, PROJECT, "helper")).toBe("2099-01-01T00:00:00.000Z");

      await store.recordInvalidNewDefinition(
        OTHER,
        PROJECT,
        "helper",
        "other-hash",
        [{ path: "", code: "bad", message: "bad" }],
        LATER,
      );
      expect((await store.getDefinition(OTHER, PROJECT, "helper"))?.currentRevision).toBe(0);
      expect((await store.getDefinition(OTHER, PROJECT, "helper"))?.fileHash).toBe("other-hash");
      expect((await store.getDefinition(LOCAL_OWNER, PROJECT, "helper"))?.currentRevision).toBe(1);
      expect((await store.getDefinition(LOCAL_OWNER, PROJECT, "helper"))?.fileHash).toBe("hash-1");
      expect(await store.listRevisions(OTHER, PROJECT, "helper")).toEqual([]);
      expect(await store.appendRevision(OTHER, PROJECT, revisionInput(LATER))).toBe(1);
      expect((await store.getDefinition(LOCAL_OWNER, PROJECT, "helper"))?.currentRevision).toBe(1);
      expect(await store.listRevisions(LOCAL_OWNER, PROJECT, "helper")).toHaveLength(1);
      expect((await store.listRevisions(OTHER, PROJECT, "helper")).map((row) => row.revision)).toEqual([1]);
    });
  });
}
