import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StagePort, StageRunResult } from "../src/agent/port.js";
import { runStageViaOpen } from "../src/agent/port.js";
import { formatRunShow } from "../src/cli/runShow.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { projectRun } from "../src/projection/projectRun.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildDebugBundle } from "../src/runstore/debugBundle.js";
import { runPipeline } from "../src/runtime/pipelineRunner.js";
import type { ProviderErrorDetail } from "../src/types/providerError.js";
import { FIXTURES_ROOT, pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const detail: ProviderErrorDetail = {
  class: "rate_limit",
  status: 429,
  code: "rate_limit_exceeded",
  provider: "openrouter",
  model: "tencent/hy4-preview",
  retries_used: 3,
  zero_usage: true,
};

const failing: StagePort = {
  openStage(input) {
    const result: StageRunResult = { ok: false, reason: "provider error: rate_limit: 429 slow down", providerError: detail };
    return {
      stageId: input.stageId ?? input.stage.id,
      async next() {
        input.onActivity?.({ event: "model_remapped", authored: "openrouter/tencent/hy4", resolved: detail.model });
        return { status: "completed", result };
      },
      deliverAnswer() {},
      async close() {},
    };
  },
  async runStage(input) {
    return runStageViaOpen(this, input);
  },
};

describe.each(["current", "next"] as const)("a provider failure on the %s engine", (engine) => {
  it("reaches the run summary, sf runs show and the debug bundle", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-provider-run-"));
    roots.push(root);
    const store = createRunStore({ rootDir: root });
    const result = await runPipeline({
      owner: LOCAL_OWNER,
      agent: failing,
      store,
      taskPath: SAMPLE_TASK,
      pipeline: pipelinePath("single"),
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      engine,
    });
    expect(result.outcome).toBe("failed");
    const run = await store.readRun(LOCAL_OWNER, result.runId!);
    expect(run.failed_provider_error).toEqual(detail);
    expect(run.failed_reason).toBe("provider error: rate_limit: 429 slow down");
    expect(projectRun(run).failed_provider_error).toEqual(detail);
    expect(formatRunShow(run, { now: Date.now() })).toContain("rate_limit · HTTP 429 · rate_limit_exceeded · 3 retries");
    const bundle = JSON.stringify(await buildDebugBundle(store, LOCAL_OWNER, result.runId!));
    expect(bundle).toContain(JSON.stringify(detail));
    expect(bundle).toContain("model_remapped");
  }, 30_000);
});
