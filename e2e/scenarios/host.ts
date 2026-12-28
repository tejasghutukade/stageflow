import path from "node:path";
import { docker, IMAGE } from "../lib/docker.js";
import { run } from "../lib/proc.js";
import { check, type Scenario } from "../lib/scenario.js";

const BROKEN: Array<[string, RegExp?]> = [
  ["tests/fixtures/pipelines/cycle.pipeline.yaml"],
  ["tests/fixtures/pipelines/duplicate-stage.pipeline.yaml"],
  ["tests/fixtures/pipelines/route-unknown-target.pipeline.yaml"],
  ["examples/memory/missing.pipeline.yaml", /pipeline\.memory_unavailable/],
];

export const VALID_PIPELINES = [
  "examples/generic-fan-in/generic-fan-in-accepted.pipeline.yaml",
  "examples/feedback-loop/feedback-loop.pipeline.yaml",
  "examples/verify-tour/verify-tour.pipeline.yaml",
  "examples/retry-tour/retry-tour.pipeline.yaml",
  "examples/plan-review/plan-review.pipeline.yaml",
  "examples/artifacts/publish-report.pipeline.yaml",
  "examples/function-tool/total-counts.pipeline.yaml",
  "examples/function-verify/score-check.pipeline.yaml",
  "examples/stage-mcp/stage-mcp.pipeline.yaml",
];

export const hostScenarios: Scenario[] = [
  {
    id: "boot",
    title: "Image boots in each token mode",
    tier: 0,
    async run(ctx) {
      const script = path.join(ctx.repoRoot, "scripts/docker-smoke.sh");
      // The image's own SHA, not HEAD: the script rebuilds, and a new SHA would discard most of the cache.
      const env = await docker(["image", "inspect", IMAGE, "--format", "{{range .Config.Env}}{{println .}}{{end}}"]);
      const sha = /^STAGEFLOW_BUILD_SHA=(.+)$/m.exec(env)?.[1];
      check(sha, `${IMAGE} has no build SHA`);
      const result = await run("bash", [script, "--image", `${IMAGE}-smoke`, "--readyz", "--check-build-sha"], {
        env: { ...process.env, STAGEFLOW_BUILD_SHA: sha },
        timeoutMs: 30 * 60_000,
      });
      check(result.code === 0, `docker-smoke.sh exited ${result.code}:\n${result.stderr.slice(-3000)}`);
    },
  },
  {
    id: "catalog-validation",
    title: "Valid catalogs validate and broken ones are rejected",
    tier: 0,
    async run(ctx) {
      const validate = (file: string) =>
        ctx.container.exec(["sf", "validate", "--pipeline", file, "--json"], { workdir: ctx.projectRoot });
      for (const file of VALID_PIPELINES) {
        const result = await validate(file);
        check(result.code === 0, `${file} should validate: ${result.stdout.slice(0, 1500)}${result.stderr}`);
      }
      for (const [file, expected] of BROKEN) {
        const result = await validate(file);
        check(result.code === 1, `${file} should be rejected, exit ${result.code}`);
        if (expected) check(expected.test(result.stdout), `${file} rejected for another reason: ${result.stdout}`);
      }
    },
  },
  {
    id: "host-api",
    title: "Auth, health, memory API, backup and CLI in the container",
    tier: 0,
    async run(ctx) {
      const anonymous = await ctx.client.raw("GET", "/api/health", undefined, { anonymous: true });
      check(anonymous.status === 401, `/api/health without a token returned ${anonymous.status}`);
      await ctx.client.get("/api/health");

      const id = `e2e-${ctx.nonce}`;
      await ctx.client.post("/api/memories", { id, description: "e2e host check" });
      const listed = await ctx.client.get<{ memories: Array<{ id: string }> }>("/api/memories");
      check(listed.memories.some((m) => m.id === id), "created memory is not listed");
      const cover = await ctx.container.exec(["test", "-f", `/data/memories/${id}/body.md`]);
      check(cover.code === 0, "created memory has no cover file on the volume");

      const page = await ctx.client.raw("GET", "/");
      check(page.status === 200 && /<div id="root"/.test(String(page.body)), "console page did not load");

      await ctx.client.post("/api/backup");
      const cli = await ctx.container.exec(["sf", "providers", "status"]);
      check(cli.code === 0, `sf providers status exited ${cli.code}: ${cli.stderr}`);
    },
  },
];
