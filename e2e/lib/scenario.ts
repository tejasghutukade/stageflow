import type { Container } from "./docker.js";
import type { HostClient } from "./hostClient.js";
import { errorForReason, ModelMiss } from "./verdict.js";

export type Ctx = {
  client: HostClient;
  container: Container;
  /** Model of the current attempt; empty for zero-model scenarios. */
  model: string;
  /** Unique per attempt, so a re-run never collides with earlier state. */
  nonce: string;
  projectRoot: string;
  runIds: string[];
  env: { webhookSecret: string };
  repoRoot: string;
  usage: { costUsd: number; tokens: number };
};

export type Scenario = {
  id: string;
  title: string;
  /** 0 needs no model, 1 is the canary, 2 pipelines and data, 3 Host features. */
  tier: 0 | 1 | 2 | 3;
  requiresPaid?: boolean;
  run(ctx: Ctx): Promise<void>;
};

export type Run = Record<string, any> & { run_id: string; status: string; stages: Array<Record<string, any>> };

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function didAct(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ModelMiss(message);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(
  probe: () => Promise<T | undefined | false>,
  timeoutMs: number,
  onTimeout: () => Error,
  intervalMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw onTimeout();
    await sleep(intervalMs);
  }
}

export const TERMINAL = ["succeeded", "failed", "cancelled"];

export async function startRun(ctx: Ctx, pipeline: string, task: string | Record<string, unknown>, extra = {}) {
  const started = await ctx.client.post<{ runId: string }>("/api/runs", {
    pipeline,
    task,
    project_root: ctx.projectRoot,
    ...extra,
  });
  ctx.runIds.push(started.runId);
  return started.runId;
}

export const getRun = (ctx: Ctx, runId: string) => ctx.client.get<Run>(`/api/runs/${runId}`);

export type DriveOptions = {
  answer?: (stageId: string) => string;
  /** Called once per failed stage; return true when it asked the Host to try again. */
  onFailedStage?: (run: Run, stage: Run["stages"][number]) => Promise<boolean>;
  timeoutMs?: number;
};

export const projectQuery = (ctx: Ctx) => `project_root=${encodeURIComponent(ctx.projectRoot)}`;

export async function expectInvocation(ctx: Ctx, functionId: string, runId: string) {
  const history = await ctx.client.get<{ invocations: Array<Record<string, any>> }>(
    `/api/functions/${functionId}/invocations?${projectQuery(ctx)}`,
  );
  check(
    history.invocations.some((i) => i.runId === runId && i.status === "succeeded"),
    `no successful ${functionId} invocation recorded for run ${runId}`,
  );
}

export function answerBody(prompt: Record<string, any>, text: string): Record<string, unknown> {
  const answer = (p: Record<string, any>) =>
    p.kind === "free_text" ? { kind: "free_text", text } : { kind: p.kind, decision: "accept" };
  if (prompt.kind === "multi_question") {
    const questions: Array<Record<string, any>> = prompt.questions ?? [];
    return {
      promptId: prompt.id,
      kind: "multi_question",
      answers: Object.fromEntries(questions.map((q) => [q.id, answer(q)])),
    };
  }
  return { promptId: prompt.id, ...answer(prompt) };
}

export async function drive(ctx: Ctx, runId: string, options: DriveOptions = {}): Promise<Run> {
  const answered = new Set<string>();
  const retried = new Set<string>();
  let last: Run | undefined;
  return until(
    async () => {
      const run = (last = await getRun(ctx, runId));
      for (const stage of run.stages) {
        const prompt = stage.pending_prompt;
        if (stage.status === "waiting_for_input" && prompt && !answered.has(prompt.id)) {
          answered.add(prompt.id);
          await ctx.client.post(
            `/api/runs/${runId}/stages/${stage.stage_id}/answer`,
            answerBody(prompt, options.answer?.(stage.stage_id) ?? "yes"),
          );
        }
        if (stage.status === "failed" && options.onFailedStage && !retried.has(stage.stage_id)) {
          if (await options.onFailedStage(run, stage)) {
            retried.add(stage.stage_id);
            return undefined;
          }
        }
      }
      if (run.waiting_kind === "feedback_loop_decision" && run.waiting_stage_id) {
        await ctx.client.post(`/api/runs/${runId}/stages/${run.waiting_stage_id}/feedback-decision`, {
          decision: "continue",
        });
      }
      return TERMINAL.includes(run.status) ? run : undefined;
    },
    options.timeoutMs ?? 10 * 60_000,
    () => {
      ctx.client.raw("POST", `/api/runs/${runId}/cancel`, { reason: "e2e timeout" }).catch(() => {});
      return new ModelMiss(`run ${runId} did not finish in time (status ${last?.status})`);
    },
  );
}

export function failureReason(run: Run): string {
  if (run.failed_reason) return String(run.failed_reason);
  for (const stage of run.stages) {
    if (stage.status !== "failed") continue;
    const failed = [...(stage.events ?? [])].reverse().find((e) => e.event === "failed");
    return String(failed?.reason ?? stage.envelope?.summary ?? "stage failed");
  }
  return String(run.cancel_reason ?? run.status);
}

export function expectSucceeded(run: Run): Run {
  if (run.status === "succeeded") return run;
  const stage = run.stages.find((s) => s.status === "failed");
  // A stage that reported failure itself is the model's doing, whatever words it used.
  if (stage?.envelope?.status === "failure") {
    throw new ModelMiss(`stage ${stage.stage_id} reported failure: ${stage.envelope.summary}`);
  }
  throw errorForReason(failureReason(run), `run ${run.run_id} ${run.status}`);
}

/** For scenarios that expect some other state: a failed run is still judged by its own reason. */
export function throwIfFailed(run: Run): Run {
  return run.status === "failed" ? expectSucceeded(run) : run;
}

export async function runPipeline(
  ctx: Ctx,
  pipeline: string,
  task: string | Record<string, unknown>,
  options: DriveOptions & { start?: Record<string, unknown> } = {},
): Promise<Run> {
  const runId = await startRun(ctx, pipeline, task, options.start);
  return expectSucceeded(await drive(ctx, runId, options));
}

export function stage(run: Run, id: string) {
  const found = run.stages.find((s) => s.stage_id === id);
  check(found, `run ${run.run_id} has no stage ${id}`);
  return found;
}

export const task = (ctx: Ctx, id: string, goal: string, input: Record<string, unknown> = {}) => ({
  id: `${id}-${ctx.nonce}`,
  goal,
  context: "Automated end-to-end check. Follow the stage instructions exactly.",
  input,
});
