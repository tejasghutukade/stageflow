import { check, didAct, drive, getRun, runPipeline, stage, startRun, task, until, type Ctx, type Run, type Scenario } from "../lib/scenario.js";

export const events = (run: Run, stageId: string): Array<Record<string, any>> => stage(run, stageId).events ?? [];

export const calledTool = (run: Run, stageId: string, tool: RegExp) =>
  events(run, stageId).some((e) => e.event === "tool_start" && tool.test(String(e.toolName)));

export const payload = (run: Run, stageId: string): Record<string, any> => stage(run, stageId).envelope?.payload ?? {};

function expectStatuses(run: Run, expected: Record<string, string>) {
  for (const [id, status] of Object.entries(expected)) {
    check(stage(run, id).status === status, `stage ${id} is ${stage(run, id).status}, expected ${status}`);
  }
}

const verification = (ctx: Ctx, runId: string, stageId: string) =>
  ctx.client.get<{ attempts: Array<{ verification_outcome: string; checks: Array<{ check_id: string; status: string }> }> }>(
    `/api/runs/${runId}/stages/${stageId}/verification`,
  );

export const pipelineScenarios: Scenario[] = [
  {
    id: "fan-out-fan-in",
    title: "Fan-out, gates and a join that receives both parents",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(
        ctx,
        "examples/generic-fan-in/generic-fan-in-accepted.pipeline.yaml",
        "examples/generic-fan-in/generic-fan-in-accepted.task.yaml",
        { answer: () => `ok token${ctx.nonce}` },
      );
      const at = (id: string, event: string) => events(run, id).find((e) => e.event === event)?.at as string;
      for (const parent of ["fan-in-research", "validation"]) {
        check(at(parent, "succeeded") <= at("synthesize", "started"), `join started before ${parent} finished`);
      }
      didAct(
        payload(run, "synthesize").received?.validation?.finding === `token${ctx.nonce}`,
        "join did not copy the parent finding",
      );
    },
  },
  {
    id: "route-conditions",
    title: "Compound route conditions, skip cascade and join",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "e2e/catalog/routing/routing.pipeline.yaml", task(ctx, "routing", "Route a record"));
      const record = payload(run, "classify");
      didAct(record.kind === "bug" && record.score === 8, `classify emitted ${JSON.stringify(record)}`);
      expectStatuses(run, {
        matched: "succeeded",
        always: "succeeded",
        join: "succeeded",
        unmatched: "skipped",
        "unmatched-child": "skipped",
      });
    },
  },
  {
    id: "route-function",
    title: "A routing function picks the next stage",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(
        ctx,
        "examples/function-manual/lane-pick.pipeline.yaml",
        "examples/function-manual/lane-pick.task.yaml",
      );
      didAct(payload(run, "decide").lane === "ship", "decide did not emit lane ship");
      expectStatuses(run, { ship: "succeeded", hold: "skipped" });
      const history = await ctx.client.get<{ invocations: Array<Record<string, any>> }>(
        `/api/functions/lane_pick/invocations?project_root=${encodeURIComponent(ctx.projectRoot)}`,
      );
      check(
        history.invocations.some((i) => i.runId === run.run_id && i.status === "succeeded"),
        "no successful lane_pick invocation recorded for the run",
      );
    },
  },
  {
    id: "clone-chain",
    title: "Clone Chain makes one instance per array element",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "e2e/catalog/clone/clone.pipeline.yaml", task(ctx, "clone", "Handle two items"));
      const items = payload(run, "emit-items").items;
      didAct(Array.isArray(items) && items.length === 2, `emit-items produced ${JSON.stringify(items)}`);
      const clones = run.stages.filter((s) => s.definition_id === "handle-item" && s.stage_id !== "handle-item");
      check(clones.length === 2, `expected 2 clone instances, got ${clones.map((s) => s.stage_id)}`);
      check(clones.every((s) => s.status === "succeeded"), "a clone instance did not succeed");
      expectStatuses(run, { gather: "succeeded" });
    },
  },
  {
    id: "feedback-loop",
    title: "A review sends work back once, then continues",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(
        ctx,
        "examples/feedback-loop/feedback-loop.pipeline.yaml",
        "examples/feedback-loop/send-back-once.task.yaml",
      );
      didAct((run.feedback_loops as unknown[]).length > 0, "review never sent the work back");
      check(stage(run, "feedback-implement").attempt_count >= 2, "send_back did not replay the implement stage");
      expectStatuses(run, { submit: "succeeded" });
    },
  },
  {
    id: "verify-checks",
    title: "Each verify check type runs and records a result",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/verify-tour/verify-tour.pipeline.yaml", "examples/verify-tour/verify-tour.task.yaml");
      for (const id of ["artifact-check", "command-check", "checklist-check", "payload-check", "gate-check", "checkout-check"]) {
        const last = (await verification(ctx, run.run_id, id)).attempts.at(-1);
        check(last && last.checks.length > 0, `${id} recorded no checks`);
        check(
          last.checks.every((c) => c.status === "passed"),
          `${id} succeeded with checks ${JSON.stringify(last.checks.map((c) => [c.check_id, c.status]))}`,
        );
      }
    },
  },
  {
    id: "retry-and-recovery",
    title: "Automatic repair, manual recovery and ordinary retry",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/retry-tour/retry-tour.pipeline.yaml", "examples/retry-tour/retry-tour.task.yaml", {
        async onFailedStage(current, failed) {
          const action = { "manual-recover": "recovery", "ordinary-retry": "retry" }[failed.stage_id as string];
          if (!action) return false;
          await ctx.client.post(`/api/runs/${current.run_id}/stages/${failed.stage_id}/${action}`);
          return true;
        },
      });
      for (const id of ["auto-repair", "manual-recover", "ordinary-retry"]) {
        didAct(stage(run, id).attempt_count >= 2, `${id} passed first time, so nothing was retried`);
      }
    },
  },
  {
    id: "operator-gate",
    title: "A gate parks the run until the answer arrives over the API",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/plan-review/plan-review.pipeline.yaml", "examples/plan-review/plan-review.task.yaml");
      didAct(events(run, "plan-review").some((e) => e.event === "waiting_for_input"), "the stage never asked the operator");
      expectStatuses(run, { "plan-review": "succeeded", "plan-review-followup": "succeeded" });
    },
  },
  {
    id: "restart-while-waiting",
    title: "A waiting run survives a Host restart",
    tier: 3,
    async run(ctx) {
      const runId = await startRun(ctx, "e2e/catalog/gate/gate.pipeline.yaml", task(ctx, "gate", "Ask before finishing"));
      const waiting = await until(
        async () => {
          const run = await getRun(ctx, runId);
          if (["succeeded", "failed"].includes(run.status)) return run;
          return run.stages.some((s) => s.pending_prompt) ? run : undefined;
        },
        5 * 60_000,
        () => new Error(`run ${runId} neither finished nor asked`),
      );
      const prompt = stage(waiting, "ask").pending_prompt;
      didAct(prompt, "the stage never asked the operator");
      await ctx.container.restart();
      const after = stage(await getRun(ctx, runId), "ask");
      check(after.status === "waiting_for_input", `after restart the stage is ${after.status}`);
      check(after.pending_prompt?.id === prompt.id, "after restart the prompt changed");
      const done = await drive(ctx, runId);
      check(done.status === "succeeded", `answered run after restart ended ${done.status}: ${done.failed_reason}`);
    },
  },
  {
    id: "cancel-running",
    title: "Cancelling stops the run and its processes",
    tier: 3,
    async run(ctx) {
      const runId = await startRun(ctx, "e2e/catalog/slow/slow.pipeline.yaml", task(ctx, "slow", "Wait a while"));
      const running = await until(
        async () => {
          const run = await getRun(ctx, runId);
          return run.status !== "running" && run.status !== "queued" && run.status !== "created"
            ? run
            : calledTool(run, "wait", /bash/) && run;
        },
        5 * 60_000,
        () => new Error(`run ${runId} never started its command`),
      );
      didAct(running.status === "running", "the stage finished before it could be cancelled");
      await ctx.client.post(`/api/runs/${runId}/cancel`, { reason: "e2e cancel" });
      const run = await getRun(ctx, runId);
      check(run.status === "cancelled", `cancelled run is ${run.status}`);
      await until(
        async () => {
          const found = await ctx.container.exec([
            "sh",
            "-c",
            "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f 2>/dev/null; echo; done | grep -c '^sleep 97' || true",
          ]);
          return found.stdout.trim() === "0";
        },
        30_000,
        () => new Error("the stage's command is still running after cancel"),
      );
    },
  },
];
