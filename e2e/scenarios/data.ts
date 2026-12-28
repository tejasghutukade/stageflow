import { check, didAct, drive, runPipeline, startRun, task, type Ctx, type Scenario } from "../lib/scenario.js";
import { errorForReason } from "../lib/verdict.js";
import { calledTool, payload } from "./pipelines.js";

export async function ensureMemory(ctx: Ctx, id: string): Promise<void> {
  const listed = await ctx.client.get<{ memories: Array<{ id: string }> }>("/api/memories");
  if (!listed.memories.some((m) => m.id === id)) {
    await ctx.client.post("/api/memories", { id, description: "Lines this pipeline has already recorded." });
  }
}

export const cover = async (ctx: Ctx, id: string) =>
  String((await ctx.client.get<{ body: string }>(`/api/memories/${id}`)).body);

export const card = async (ctx: Ctx, id: string, key: string, previous = false) => {
  const res = await ctx.client.raw<{ body?: string }>(
    "GET",
    `/api/memories/${id}/cards${previous ? "/previous" : ""}?key=${encodeURIComponent(key)}`,
  );
  return res.status === 200 ? res.body.body?.trim() : undefined;
};

export const dataScenarios: Scenario[] = [
  {
    id: "memory-across-runs",
    title: "A later run reads what an earlier run wrote",
    tier: 2,
    async run(ctx) {
      await ensureMemory(ctx, "notebook");
      const note = `marker ${ctx.nonce} was recorded.`;
      const wrote = await runPipeline(ctx, "examples/memory/remember.pipeline.yaml", task(ctx, "remember", "Add a note", { note }));
      didAct(calledTool(wrote, "record", /replace_memory/), "record never wrote the memory");
      didAct((await cover(ctx, "notebook")).includes(ctx.nonce), "the written page lacks the note");

      const read = await runPipeline(ctx, "examples/memory/recall.pipeline.yaml", "examples/memory/recall.task.yaml");
      didAct(calledTool(read, "read-page", /read_memory/), "recall never read the memory");
      check((await cover(ctx, "notebook")).includes(ctx.nonce), "the note was lost after a read-only run");
      didAct(String(payload(read, "read-page").page).includes(ctx.nonce), "recall did not report the note");
    },
  },
  {
    id: "memory-cards",
    title: "Cards are added once, then updated with the previous copy kept",
    tier: 2,
    async run(ctx) {
      await ensureMemory(ctx, "notebook");
      const key = `ticket-${ctx.nonce}`;
      const first = `first note ${ctx.nonce}`;
      const second = `second note ${ctx.nonce}`;
      const filed = await runPipeline(ctx, "examples/memory/file-card.pipeline.yaml", task(ctx, "file", "File a card", { key, note: first }));
      didAct(calledTool(filed, "file", /add_memory_card/), "the card was never added");
      didAct((await card(ctx, "notebook", key)) === first, "the card holds other text");

      const again = await startRun(ctx, "examples/memory/file-card.pipeline.yaml", task(ctx, "again", "File it again", { key, note: second }));
      const duplicate = await drive(ctx, again);
      // A failed stage is expected here; a provider error is not.
      if (duplicate.status !== "succeeded") {
        const error = errorForReason(String(duplicate.failed_reason ?? ""), "duplicate add");
        if (error.constructor.name === "ProviderError") throw error;
      }
      check((await card(ctx, "notebook", key)) === first, "a second add overwrote the card");

      const updated = await startRun(ctx, "examples/memory/update-card.pipeline.yaml", task(ctx, "update", "Update the card", { key, note: second }));
      const done = await drive(ctx, updated);
      didAct(done.status === "succeeded", `update run ended ${done.status}: ${done.failed_reason}`);
      didAct((await card(ctx, "notebook", key)) === second, "the card was not updated");
      check((await card(ctx, "notebook", key, true)) === first, "the previous copy is missing or wrong");
    },
  },
  {
    id: "artifacts",
    title: "A stage publishes artifacts that appear in the index",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/artifacts/publish-report.pipeline.yaml", "examples/artifacts/publish-report.task.yaml");
      didAct(calledTool(run, "publish-report", /publish_artifact/), "publish_artifact was never called");
      const index = await ctx.client.get<{ artifacts: Array<Record<string, any>> }>(
        `/api/artifacts?project_root=${encodeURIComponent(ctx.projectRoot)}&limit=100`,
      );
      for (const id of ["weekly-report", "metrics-table"]) {
        const found = index.artifacts.find((a) => a.id === id);
        check(found, `artifact ${id} is not indexed`);
        const content = await ctx.client.raw(
          "GET",
          `/api/artifacts/${encodeURIComponent(found.key.slice(0, found.key.lastIndexOf("/")))}/${id}/content?project_root=${encodeURIComponent(ctx.projectRoot)}`,
        );
        check(content.status === 200, `artifact ${id} content returned ${content.status}`);
      }
    },
  },
  {
    id: "function-tool",
    title: "A stage calls a tool function",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/function-tool/total-counts.pipeline.yaml", "examples/function-tool/total-counts.task.yaml");
      didAct(calledTool(run, "total", /total_counts/), "total_counts was never called");
      await expectInvocation(ctx, "total_counts", run.run_id);
    },
  },
  {
    id: "function-verify",
    title: "A verification function gates a stage",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/function-verify/score-check.pipeline.yaml", "examples/function-verify/score-check.task.yaml");
      await expectInvocation(ctx, "score_check", run.run_id);
    },
  },
  {
    id: "stage-mcp",
    title: "A stage calls a tool on its MCP server",
    tier: 2,
    async run(ctx) {
      const run = await runPipeline(ctx, "examples/stage-mcp/stage-mcp.pipeline.yaml", "examples/stage-mcp/stage-mcp.task.yaml");
      didAct(calledTool(run, "use-echo", /echo/), "the echo tool was never called");
      check(
        run.stages[0]!.events.some((e: any) => e.event === "tool_end" && /echo/.test(e.toolName) && !e.isError),
        "the echo tool returned an error",
      );
    },
  },
  {
    id: "stage-mcp-dead-server",
    title: "A stage whose MCP server cannot start fails clearly",
    tier: 2,
    async run(ctx) {
      const res = await ctx.client.raw<{ runId?: string }>("POST", "/api/runs", {
        pipeline: "examples/stage-mcp/stage-mcp-dead.pipeline.yaml",
        task: "examples/stage-mcp/stage-mcp-dead.task.yaml",
        project_root: ctx.projectRoot,
      });
      let reason = JSON.stringify(res.body);
      if (res.status < 300 && res.body.runId) {
        ctx.runIds.push(res.body.runId);
        const run = await drive(ctx, res.body.runId);
        check(run.status === "failed", `run with a dead MCP server ended ${run.status}`);
        reason = String(run.failed_reason);
      } else {
        check(res.status < 500, `start returned ${res.status}: ${reason}`);
      }
      check(/mcp|dead|command_not_on_path|connect_failed|ENOENT/i.test(reason), `failure does not name the server: ${reason}`);
    },
  },
];

async function expectInvocation(ctx: Ctx, functionId: string, runId: string) {
  const history = await ctx.client.get<{ invocations: Array<Record<string, any>> }>(
    `/api/functions/${functionId}/invocations?project_root=${encodeURIComponent(ctx.projectRoot)}`,
  );
  check(
    history.invocations.some((i) => i.runId === runId && i.status === "succeeded"),
    `no successful ${functionId} invocation recorded for run ${runId}`,
  );
}
