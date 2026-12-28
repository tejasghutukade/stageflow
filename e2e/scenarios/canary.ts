import { calledTool, payload } from "./pipelines.js";
import { didAct, runPipeline, task, type Scenario } from "../lib/scenario.js";

export const canary: Scenario = {
  id: "canary",
  title: "Each candidate model can call tools and emit an envelope",
  tier: 1,
  async run(ctx) {
    const run = await runPipeline(ctx, "e2e/catalog/canary/canary.pipeline.yaml", task(ctx, "canary", "Echo a token", { token: ctx.nonce }), {
      timeoutMs: 3 * 60_000,
    });
    didAct(calledTool(run, "canary", /write_stage_artifact/), "the model never wrote the artifact");
    didAct(payload(run, "canary").token === ctx.nonce, "the model emitted a different token");
  },
};
