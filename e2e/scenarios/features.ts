import { createHmac, randomUUID } from "node:crypto";
import { check, didAct, drive, expectSucceeded, sleep, until, type Ctx, type Scenario } from "../lib/scenario.js";
import { errorForReason } from "../lib/verdict.js";
import { card, ensureMemory } from "./data.js";

const root = (ctx: Ctx) => `project_root=${encodeURIComponent(ctx.projectRoot)}`;

async function followRun(ctx: Ctx, runId: string) {
  ctx.runIds.push(runId);
  return expectSucceeded(await drive(ctx, runId));
}

async function evalRun(ctx: Ctx, maxCostUsd: number) {
  await ctx.client.post("/api/evals/sample", { project_root: "workspace", kind: "stage" }, [409]);
  const started = await ctx.client.post<{ eval_run_id: string }>("/api/evals/critique-sample/runs", {
    project_root: "workspace",
    model: ctx.model,
    repeats: 1,
    max_cost_usd: maxCostUsd,
    label: `e2e-${ctx.nonce}`,
    started_via: "cli",
  });
  const detail = await until(
    async () => {
      const current = await ctx.client.get<Record<string, any>>(`/api/eval-runs/${started.eval_run_id}`);
      return ["queued", "running"].includes(current.status) ? undefined : current;
    },
    20 * 60_000,
    () => new Error(`eval run ${started.eval_run_id} never finished`),
    5000,
  );
  ctx.usage.costUsd += Number(detail.progress?.cost_usd ?? 0);
  const exported = await ctx.client.get<{ results: Array<Record<string, any>> }>(
    `/api/eval-runs/${started.eval_run_id}/export?what=results`,
  );
  for (const r of exported.results) ctx.usage.tokens += Number(r.tokens_in ?? 0) + Number(r.tokens_out ?? 0);
  return { detail, results: exported.results };
}

async function createAgent(ctx: Ctx, definition: Record<string, unknown>) {
  const id = `e2e_${ctx.nonce}`;
  await ctx.client.post(`/api/agents?${root(ctx)}`, {
    definition: {
      id,
      name: id,
      model: { backend: "pi", id: ctx.model },
      web_chat: { enabled: false },
      observability: { capture: "full" },
      limits: { session_minutes: 10, max_turns: 12 },
      ...definition,
    },
  });
  await ctx.client.post(`/api/agents/${id}/enable?${root(ctx)}`);
  return id;
}

function checkTurn(ctx: Ctx, session: Record<string, any>) {
  for (const turn of session.turns ?? []) {
    ctx.usage.costUsd += Number(turn.costUsd ?? 0);
    ctx.usage.tokens += Number(turn.inputTokens ?? 0) + Number(turn.outputTokens ?? 0);
  }
  const last = session.turns?.at(-1);
  if (last?.status !== "succeeded") {
    throw errorForReason(String(last?.errorMessage ?? last?.errorCode ?? last?.status), "agent turn");
  }
}

export const featureScenarios: Scenario[] = [
  {
    id: "trigger-manual",
    title: "A manual trigger starts its pipeline",
    tier: 3,
    async run(ctx) {
      const fired = await ctx.client.post<{ runId: string }>(`/api/triggers/e2e-manual/fire?${root(ctx)}`);
      await followRun(ctx, fired.runId);
    },
  },
  {
    id: "trigger-webhook",
    title: "A signed webhook fires once; bad signatures and redeliveries do not",
    tier: 3,
    async run(ctx) {
      const body = JSON.stringify({ action: "opened", nonce: ctx.nonce });
      const send = (secret: string, delivery: string) =>
        ctx.client.raw<Record<string, any>>("POST", `/api/triggers/e2e-webhook/webhook?${root(ctx)}`, undefined, {
          anonymous: true,
          rawBody: body,
          headers: {
            "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
            "idempotency-key": delivery,
          },
        });
      const delivery = randomUUID();
      const forged = await send("wrong-secret", randomUUID());
      check(forged.status === 401, `a bad signature returned ${forged.status}`);
      const first = await send(ctx.env.webhookSecret, delivery);
      check(first.status === 201 && first.body.runId, `webhook returned ${first.status} ${JSON.stringify(first.body)}`);
      const second = await send(ctx.env.webhookSecret, delivery);
      check(
        second.body.duplicate === true && second.body.runId === first.body.runId,
        `redelivery returned ${JSON.stringify(second.body)}`,
      );
      await followRun(ctx, first.body.runId);
    },
  },
  {
    id: "trigger-schedule",
    title: "A schedule trigger fires on its own",
    tier: 3,
    async run(ctx) {
      const find = async () => {
        const list = await ctx.client.get<{ triggers: Array<Record<string, any>> }>("/api/triggers");
        return list.triggers.find((t) => t.id === "e2e-schedule");
      };
      const before = (await find())?.last_run_id;
      const toggle = (enabled: boolean) =>
        ctx.client.patch("/api/triggers/e2e-schedule", { enabled, project_root: ctx.projectRoot });
      await toggle(true);
      let runId: string;
      try {
        runId = await until(
          async () => {
            const last = (await find())?.last_run_id;
            return last !== before && last;
          },
          3 * 60_000,
          () => new Error("the schedule trigger did not fire within three minutes"),
        );
      } finally {
        await toggle(false);
      }
      await followRun(ctx, runId);
    },
  },
  {
    id: "eval-run",
    title: "The sample eval runs every case and records results",
    tier: 3,
    async run(ctx) {
      const { detail, results } = await evalRun(ctx, 0.25);
      const broken = results.find((r) => r.status !== "completed");
      if (broken) throw errorForReason(String(broken.error_message ?? broken.status), `eval case ${broken.case_id}`);
      check(detail.status === "completed", `eval run ended ${detail.status}: ${detail.status_reason}`);
      check(results.length === detail.progress.cases_total, `recorded ${results.length} of ${detail.progress.cases_total} cases`);
    },
  },
  {
    id: "eval-budget",
    title: "An eval stops at its cost limit",
    tier: 3,
    requiresPaid: true,
    async run(ctx) {
      const { detail, results } = await evalRun(ctx, 0.000001);
      const errored = results.find((r) => r.status === "error");
      if (errored) throw errorForReason(String(errored.error_message), "eval case");
      check(detail.status === "budget_stopped", `eval over its limit ended ${detail.status}`);
    },
  },
  {
    id: "agent-memory",
    title: "A project agent stores a memory card from chat",
    tier: 3,
    async run(ctx) {
      const memory = "e2e_agent_memory";
      await ensureMemory(ctx, memory);
      const id = await createAgent(ctx, {
        instructions: "Do exactly what the user asks with your memory tools, then reply with one word.",
        memories: [memory],
      });
      const session = await ctx.client.raw<Record<string, any>>(
        "POST",
        `/api/agents/${id}/chat?${root(ctx)}`,
        { message: `Call add_memory_card with memory "${memory}", key "k-${ctx.nonce}" and content "value ${ctx.nonce}".` },
        { timeoutMs: 280_000 },
      );
      if (session.status !== 200) throw errorForReason(JSON.stringify(session.body), `chat returned ${session.status}`);
      checkTurn(ctx, session.body);
      didAct(
        session.body.spans?.some((s: any) => /add_memory_card/.test(s.name)),
        "the agent never called add_memory_card",
      );
      check((await card(ctx, memory, `k-${ctx.nonce}`)) === `value ${ctx.nonce}`, "the card the agent added is not stored");
    },
  },
  {
    id: "agent-approval",
    title: "A denied approval leaves the tool unexecuted",
    tier: 3,
    async run(ctx) {
      const id = await createAgent(ctx, {
        instructions: "Use the write tool when asked to save a file. If it is refused, say so and stop.",
        tools: { builtin: ["write"] },
        approvals: { ask_first: ["write"] },
      });
      const file = `e2e-${ctx.nonce}.txt`;
      let settled = false;
      const chat = ctx.client
        .raw<string>(
          "POST",
          `/api/agents/${id}/chat?${root(ctx)}`,
          { message: `Save a file named ${file} containing the word hello.`, stream: true },
          { timeoutMs: 280_000 },
        )
        .finally(() => (settled = true));
      chat.catch(() => {});
      const pending = await until(
        async () => {
          const list = await ctx.client.get<{ approvals: Array<Record<string, any>> }>(`/api/agents/approvals?${root(ctx)}`);
          const mine = list.approvals.find((a) => a.agentId === id && a.status === "pending");
          return mine ?? (settled ? { none: true } : undefined);
        },
        4 * 60_000,
        () => new Error("the agent neither asked for approval nor finished"),
      );
      if (!pending.none) {
        await ctx.client.post(`/api/agents/${id}/sessions/${pending.sessionId}/approval/deny?${root(ctx)}`);
      }
      const reply = await chat;
      if (reply.status !== 200) throw errorForReason(JSON.stringify(reply.body), `chat returned ${reply.status}`);
      const frames = String(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const failed = frames.find((f) => f.type === "error");
      if (failed) throw errorForReason(String(failed.message ?? failed.code), "agent turn");
      didAct(!pending.none, "the agent never tried to write the file");
      await sleep(1000);
      const session = await ctx.client.get<Record<string, any>>(`/api/agents/${id}/sessions/${pending.sessionId}?${root(ctx)}`);
      checkTurn(ctx, session);
      check(session.approvals.some((a: any) => a.status === "denied"), "the denial was not recorded");
      const found = await ctx.container.exec(["sh", "-c", `find /opt/stageflow /data /tmp -name '${file}' 2>/dev/null | head -1`]);
      check(found.stdout.trim() === "", `the denied write happened anyway: ${found.stdout}`);
    },
  },
  {
    id: "a2a",
    title: "Another agent invokes a published pipeline over A2A",
    tier: 3,
    async run(ctx) {
      const id = `e2e-${ctx.nonce}`;
      await ctx.client.post("/api/a2a/enable", { public_url: ctx.client.url });
      const caller = await ctx.client.post<{ token: string }>("/api/a2a/callers", { id });
      await ctx.client.post("/api/a2a/publications", {
        id,
        name: id,
        description: "e2e",
        project_root: ctx.projectRoot,
        pipeline: "e2e/catalog/ack/ack.pipeline.yaml",
        goal: "Acknowledge a smoke run",
        allowed_callers: [id],
        results: { stage: "ack", include_payload: true, artifacts: [] },
      });
      const rpc = async (method: string, params: unknown) => {
        const res = await ctx.client.raw<Record<string, any>>(
          "POST",
          "/a2a",
          { jsonrpc: "2.0", id: 1, method, params },
          { headers: { authorization: `Bearer ${caller.token}`, "a2a-version": "1.0" } },
        );
        check(res.status === 200 && !res.body.error, `A2A ${method}: ${res.status} ${JSON.stringify(res.body)}`);
        return res.body.result;
      };
      const sent = await rpc("SendMessage", {
        message: {
          messageId: randomUUID(),
          role: "ROLE_USER",
          parts: [{ data: { contractVersion: 1, operation: "invoke", capability: id, input: { nonce: ctx.nonce } } }],
        },
      });
      const done = await until(
        async () => {
          const current = await rpc("GetTask", { id: sent.task.id });
          return /COMPLETED|FAILED|CANCELED|INPUT_REQUIRED/.test(current.status.state) ? current : undefined;
        },
        10 * 60_000,
        () => new Error(`A2A task ${sent.task.id} never finished`),
        3000,
      );
      if (done.status.state !== "TASK_STATE_COMPLETED") {
        throw errorForReason(JSON.stringify(done.status), "A2A task");
      }
      check(done.artifacts?.some((a: any) => a.artifactId === "result"), "completed task has no result artifact");
    },
  },
];
