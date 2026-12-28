import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { parseOptions, readKey, selectScenarios, USAGE, UsageError, type Options } from "./lib/cli.js";
import { buildRunArgs, Container, CONTAINER_PROJECT_ROOT, docker, IMAGE } from "./lib/docker.js";
import { HostClient } from "./lib/hostClient.js";
import { buildRungs, paidBlockedReason, type ModelsConfig } from "./lib/ladder.js";
import { assertKeyUsable, getKeyInfo, listModels, type KeyInfo } from "./lib/openrouter.js";
import { run as runProcess } from "./lib/proc.js";
import { buildProject, type Project } from "./lib/render.js";
import { exitCodeFor, renderBrief, summaryLine, Writer, type ReportData, type ScenarioResult } from "./lib/report.js";
import type { Ctx, Scenario } from "./lib/scenario.js";
import { runAttempts, type Attempt, type Rung } from "./lib/verdict.js";
import { SCENARIOS } from "./scenarios/index.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const MIN_SCORE = 1;
const UNUSED_MODEL = "openrouter/openai/gpt-oss-20b";

const log = (line: string) => process.stdout.write(`${line}\n`);

type Models = { key: string; start: KeyInfo; rungs: Rung[]; skipped: Array<{ model: string; reason: string }> };

async function prepareModels(options: Options): Promise<Models> {
  const env = options.envFile ? { ...parseEnv(readFileSync(options.envFile, "utf8")), ...process.env } : process.env;
  const key = readKey(env);
  const start = await getKeyInfo(key);
  assertKeyUsable(start);
  const config = parse(readFileSync(path.join(repoRoot, "e2e/models.yaml"), "utf8")) as ModelsConfig;
  const { rungs, skipped } = buildRungs({
    config,
    models: await listModels(),
    freeRemaining: start.free_model_daily_requests?.remaining,
  });
  if (options.maxCostUsd === 0 && !rungs.some((r) => r.free)) {
    throw new Error("No free model is available and --max-cost-usd is 0.");
  }
  if (rungs.length === 0) throw new Error("No model in e2e/models.yaml is available on OpenRouter.");
  return { key, start, rungs, skipped };
}

async function buildImage(writer: Writer, commit: string): Promise<void> {
  log("Building stageflow:e2e from the working tree (log: build.log) …");
  let output = "";
  const result = await runProcess(
    "docker",
    ["build", "--build-arg", `STAGEFLOW_BUILD_SHA=${commit}`, "-t", IMAGE, repoRoot],
    { onOutput: (chunk) => (output += chunk) },
  );
  writer.write("build.log", output);
  if (result.code !== 0) throw new Error(`docker build failed:\n${output.slice(-3000)}`);
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    log(USAGE);
    return 0;
  }
  if (options.list) {
    for (const s of SCENARIOS) log(`${String(s.tier)}  ${s.id.padEnd(24)} ${s.title}`);
    return 0;
  }
  const selected = selectScenarios(SCENARIOS, options);
  const models = selected.some((s) => s.tier > 0) ? await prepareModels(options) : undefined;
  await docker(["info", "--format", "{{.ServerVersion}}"]);

  const startedAt = new Date().toISOString();
  const stamp = startedAt.replace(/[:.]/g, "-").slice(0, 19);
  const token = randomBytes(32).toString("hex");
  const webhookSecret = randomBytes(24).toString("hex");
  const writer = new Writer(path.join(repoRoot, ".scratch/e2e", stamp), [models?.key ?? "", token, webhookSecret]);
  const tokenFile = path.join(writer.dir, "control-token");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  log(`Run directory: ${writer.dir}`);

  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot }).toString().trim();
  const project: Project = buildProject({ repoRoot, dir: path.join(writer.dir, "project") });
  project.setModel(models?.rungs[0]!.model ?? UNUSED_MODEL);
  if (options.build) await buildImage(writer, commit);

  const container = new Container(`stageflow-e2e-${process.pid}`, `stageflow-e2e-${process.pid}`);
  const interrupted = () => {
    log("\nInterrupted; removing the Host.");
    void container.remove().then(() => process.exit(130));
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);

  const results: ScenarioResult[] = [];
  let keep = options.keep;
  let spentUsd = 0;
  let rungs = models?.rungs ?? [];
  const client = new HostClient(() => container.url, token);

  const report = (): ReportData => ({
    startedAt,
    suite: options.only.length ? `only ${options.only.join(",")}` : options.suite,
    commit: commit.slice(0, 12),
    models: { rungs: rungs.map((r) => r.model), skipped: models?.skipped ?? [] },
    spentUsd,
    scenarios: results,
  });
  const save = () => writer.write("report.json", report());

  try {
    const secretEnv: NodeJS.ProcessEnv = {
      STAGEFLOW_CONTROL_TOKEN: token,
      E2E_WEBHOOK_SECRET: webhookSecret,
      ...(models ? { STAGEFLOW_PROVIDER_OPENROUTER_API_KEY: models.key } : {}),
    };
    await container.start(
      buildRunArgs({
        name: container.name,
        volume: container.volume,
        image: IMAGE,
        projectDir: project.dir,
        secretEnvNames: Object.keys(secretEnv),
        env: {
          STAGEFLOW_ENSURE_PROJECT_ROOTS: CONTAINER_PROJECT_ROOT,
          STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "5000",
          STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND: "0",
          MIN_SCORE: String(MIN_SCORE),
          OPENUI_TELEMETRY_DISABLED: "1",
          DO_NOT_TRACK: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: "*",
        },
      }),
      { ...process.env, ...secretEnv },
    );
    log(`Host: ${container.url}`);

    const context = (model: string): Ctx => ({
      client,
      container,
      model,
      nonce: randomBytes(4).toString("hex"),
      projectRoot: CONTAINER_PROJECT_ROOT,
      runIds: [],
      env: { webhookSecret, minScore: MIN_SCORE },
      repoRoot,
      usage: { costUsd: 0, tokens: 0 },
    });

    const collect = async (scenario: Scenario, contexts: Ctx[], result: ScenarioResult) => {
      result.runIds = contexts.flatMap((c) => c.runIds);
      result.costUsd = contexts.reduce((sum, c) => sum + c.usage.costUsd, 0);
      result.tokens = contexts.reduce((sum, c) => sum + c.usage.tokens, 0);
      const keepEvidence = result.verdict !== "pass" || result.flaky;
      for (const runId of result.runIds) {
        const res = await client.raw<Record<string, any>>("GET", `/api/runs/${runId}`).catch(() => undefined);
        if (res?.status !== 200) continue;
        result.costUsd += Number(res.body.total_cost_usd ?? 0);
        result.tokens += Number(res.body.total_tokens ?? 0);
        if (keepEvidence) result.evidence.push(writer.write(`evidence/${scenario.id}/run-${runId}.json`, res.body));
      }
      if (keepEvidence) {
        result.evidence.push(writer.write(`evidence/${scenario.id}/container.log`, await container.logs(400)));
      }
      results.push(result);
      log(summaryLine(result));
      save();
    };

    const single = async (scenario: Scenario, ctx: Ctx, rung?: Rung): Promise<Attempt> => {
      const base = { model: rung?.model ?? "", free: rung?.free ?? false };
      const outcome = await runAttempts({
        rungs: [rung ?? { model: "", free: true }],
        attempt: () => scenario.run(ctx),
        paidBlocked: async () => undefined,
      });
      return { ...base, ...outcome.attempts[0]! };
    };

    let gate: string | undefined;
    for (const scenario of selected) {
      const started = Date.now();
      const result: ScenarioResult = {
        id: scenario.id,
        title: scenario.title,
        tier: scenario.tier,
        verdict: "skipped",
        attempts: [],
        durationMs: 0,
        runIds: [],
        evidence: [],
      };
      const contexts: Ctx[] = [];
      if (gate !== undefined) {
        result.reason = gate;
      } else if (scenario.tier === 0) {
        contexts.push(context(""));
        const attempt = await single(scenario, contexts[0]!);
        result.verdict = attempt.outcome === "pass" ? "pass" : "fail";
        if (attempt.detail) result.reason = attempt.detail;
      } else if (scenario.id === "canary") {
        const reference = rungs.find((r) => !r.free);
        const candidates = rungs.filter((r) => r.free || (r === reference && options.maxCostUsd > 0));
        for (const rung of candidates) {
          project.setModel(rung.model);
          contexts.push(context(rung.model));
          result.attempts.push(await single(scenario, contexts.at(-1)!, rung));
          log(`  canary ${rung.model}: ${result.attempts.at(-1)!.outcome}`);
        }
        const passed = new Set(result.attempts.filter((a) => a.outcome === "pass").map((a) => a.model));
        const platform = result.attempts.find((a) => a.outcome === "platform_failure");
        // A free model that fails the canary is dropped; paid ones stay as the fallback.
        rungs = rungs.filter((r) => !r.free || passed.has(r.model));
        result.verdict = platform ? "fail" : passed.size > 0 ? "pass" : "inconclusive";
        const why = platform ?? result.attempts.find((a) => a.outcome !== "pass");
        if (why?.detail) result.reason = why.detail;
      } else {
        const info = await getKeyInfo(models!.key);
        if ((info.free_model_daily_requests?.remaining ?? Infinity) < 10) rungs = rungs.filter((r) => !r.free);
        const outcome = await runAttempts({
          rungs,
          ...(scenario.requiresPaid ? { requiresPaid: true } : {}),
          paidBlocked: async () =>
            paidBlockedReason({
              maxCostUsd: options.maxCostUsd,
              usageAtStart: models!.start.usage,
              usageNow: (await getKeyInfo(models!.key)).usage,
            }),
          attempt: async (rung) => {
            project.setModel(rung.model);
            contexts.push(context(rung.model));
            await scenario.run(contexts.at(-1)!);
          },
        });
        result.verdict = outcome.verdict;
        result.flaky = outcome.flaky;
        result.attempts = outcome.attempts;
        if (outcome.reason) result.reason = outcome.reason;
        const after = await getKeyInfo(models!.key);
        const used = after.free_model_daily_requests?.used;
        const before = info.free_model_daily_requests?.used;
        if (used !== undefined && before !== undefined) result.freeRequests = used - before;
      }
      result.durationMs = Date.now() - started;
      if (models) spentUsd = (await getKeyInfo(models.key)).usage - models.start.usage;
      await collect(scenario, contexts, result);
      // A broken build or boot spends no quota, and nothing runs without a working model.
      if (scenario.tier === 0 && result.verdict === "fail") gate = "a zero-model check failed";
      if (scenario.id === "canary" && result.verdict !== "pass") gate = "no model passed the canary";
    }
  } finally {
    const failed = results.some((r) => r.verdict === "fail");
    keep ||= failed;
    const running = container.url !== "";
    if (running) writer.write("container.log", await container.logs());
    save();
    const standing = path.join(repoRoot, "e2e/AGENT.md");
    const brief = writer.write(
      "AGENT.md",
      renderBrief({
        standing: existsSync(standing) ? readFileSync(standing, "utf8") : "",
        report: report(),
        ...(keep && running
          ? {
              host: {
                url: container.url,
                container: container.name,
                tokenFile,
                teardown: `docker rm -f ${container.name} && docker volume rm ${container.volume}`,
              },
            }
          : {}),
      }),
    );
    if (!keep || !running) await container.remove();
    log(`\nPaid spend: $${spentUsd.toFixed(4)}\nReport: ${path.join(writer.dir, "report.json")}\nAgent brief: ${brief}`);
    if (keep && running) log(`Host still running at ${container.url} (${container.name}).`);
  }
  return exitCodeFor(results);
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`e2e: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) process.stderr.write(`\n${USAGE}\n`);
    process.exit(2);
  },
);
