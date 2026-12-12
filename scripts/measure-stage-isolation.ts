/**
 * Measures what running stages in the Host (`inprocess`) costs compared with a worker per stage (`process`).
 *
 * For each mode and each stage count it starts a fresh Host, points it at a scripted fake model, runs that
 * many one-stage runs at once, and records the Host's memory, its event-loop delay and `/api/health` latency.
 * No real model or network is used.
 *
 *   npx tsx scripts/measure-stage-isolation.ts [--counts 1,5,10] [--modes inprocess,process] [--json]
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const probe = path.join(repo, "scripts", "measure", "elProbe.mjs");
const TOKEN = "measure-control-token-0123456789abcdef0123";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}
const counts = arg("counts", "1,5,10").split(",").map(Number);
const modes = arg("modes", "inprocess,process").split(",");
const asJson = process.argv.includes("--json");

type Bash = { name: "bash"; args: { command: string } };

/** The scripted model: two shell commands, then the envelope. */
function nextToolCall(toolResults: number): { name: string; args: unknown } {
  if (toolResults === 0) return { name: "bash", args: { command: "ls -la >/dev/null && sleep 0.4 && echo listed" } satisfies Bash["args"] };
  if (toolResults === 1) return { name: "bash", args: { command: "for i in 1 2 3; do echo $i; done; sleep 0.4" } satisfies Bash["args"] };
  return { name: "emit_stage_envelope", args: { status: "success", summary: "measured", artifacts: [], payload: {} } };
}

function chunk(delta: unknown, finish: string | null) {
  return `data: ${JSON.stringify({ id: "cmpl-measure", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

function startFakeModel(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let messages: { role: string }[] = [];
      try {
        messages = (JSON.parse(body) as { messages?: { role: string }[] }).messages ?? [];
      } catch {
        // not a chat request
      }
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const call = nextToolCall(messages.filter((m) => m.role === "tool").length);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(chunk({ role: "assistant", content: null }, null));
      res.write(chunk({ tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 10)}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
      res.write(chunk({}, "tool_calls"));
      res.write(`data: ${JSON.stringify({ id: "cmpl-measure", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port })));
}

function psTable(): Map<number, { ppid: number; rssKb: number }> {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf8" });
  const table = new Map<number, { ppid: number; rssKb: number }>();
  for (const line of out.split("\n")) {
    const [pid, ppid, rss] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && ppid !== undefined && rss !== undefined && Number.isFinite(pid)) table.set(pid, { ppid, rssKb: rss });
  }
  return table;
}

function memoryMb(hostPid: number): { host: number; total: number } {
  const table = psTable();
  const family = new Set<number>([hostPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, row] of table) {
      if (!family.has(pid) && family.has(row.ppid)) {
        family.add(pid);
        grew = true;
      }
    }
  }
  let total = 0;
  for (const pid of family) total += table.get(pid)?.rssKb ?? 0;
  return { host: (table.get(hostPid)?.rssKb ?? 0) / 1024, total: total / 1024 };
}

const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
};

async function api(base: string, method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

type Cell = { mode: string; stages: number; ok: number; wallS: number; hostMbMax: number; totalMbMax: number; elP50: number; elP99: number; elMax: number; healthP50: number; healthP99: number };

async function measure(mode: string, stages: number, modelPort: number): Promise<Cell> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "sf-measure-")));
  const home = path.join(dir, "home");
  const cred = path.join(dir, "cred");
  const project = dir;
  mkdirSync(path.join(cred, "agent"), { recursive: true });
  writeFileSync(path.join(cred, "agent", "auth.json"), JSON.stringify({ measure: { type: "api_key", key: "measure-key" } }));
  writeFileSync(
    path.join(cred, "agent", "models.json"),
    JSON.stringify({ providers: { measure: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: "openai-completions", apiKey: "measure-key", models: [{ id: "scripted" }] } } }),
  );
  writeFileSync(
    path.join(project, "measure.pipeline.yaml"),
    [
      "id: measure",
      "stages:",
      "  - id: work",
      "    system_prompt: Run two shell commands, then emit success.",
      "    model: measure/scripted",
      "    io:",
      "      input:",
      "        schema:",
      "          type: object",
      "      output:",
      "        schema:",
      "          type: object",
      "",
    ].join("\n"),
  );
  const port = 20000 + Math.floor(Math.random() * 20000);
  const probeFile = path.join(dir, "el.json");
  const host: ChildProcess = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--import", probe, path.join(repo, "src", "cli.ts"), "ui", "--port", String(port), "--no-open"],
    {
      cwd: project,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        STAGEFLOW_HOME: home,
        STAGEFLOW_CREDENTIAL_HOME: cred,
        STAGEFLOW_CONTROL_TOKEN: TOKEN,
        STAGEFLOW_STAGE_EXECUTION: mode,
        STAGEFLOW_MAX_CONCURRENT_RUNS: String(stages),
        STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES: String(stages),
        STAGEFLOW_NO_AUTOSTART: "1",
        STAGEFLOW_NO_STARTERS: "1",
        STAGEFLOW_MIN_FREE_DISK_BYTES: "0",
        DO_NOT_TRACK: "1",
        SF_EL_PROBE_FILE: probeFile,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let hostErr = "";
  host.stderr?.on("data", (d) => (hostErr += d));
  const base = `http://127.0.0.1:${port}`;
  try {
    const startedAt = Date.now();
    while (true) {
      if (host.exitCode !== null) throw new Error(`Host exited: ${hostErr.slice(-800)}`);
      if (Date.now() - startedAt > 90_000) throw new Error(`Host did not start: ${hostErr.slice(-800)}`);
      try {
        if ((await fetch(`${base}/livez`)).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 1500));
    host.kill("SIGUSR2");
    await new Promise((r) => setTimeout(r, 400));

    const memHost: number[] = [];
    const memTotal: number[] = [];
    const health: number[] = [];
    const t0 = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < stages; i += 1) {
      const started = await api(base, "POST", "/api/runs", { task: { id: `t${i}`, goal: "measure" }, pipeline: "measure.pipeline.yaml" });
      if (started.status !== 202) throw new Error(`start failed: ${started.status} ${JSON.stringify(started.json)}`);
      ids.push(started.json.runId as string);
    }
    let statuses: string[] = [];
    while (Date.now() - t0 < 180_000) {
      const mem = memoryMb(host.pid!);
      memHost.push(mem.host);
      memTotal.push(mem.total);
      const h0 = performance.now();
      await api(base, "GET", "/api/health");
      health.push(performance.now() - h0);
      statuses = await Promise.all(ids.map(async (id) => (await api(base, "GET", `/api/runs/${id}`)).json.status as string));
      if (statuses.every((s) => s === "succeeded" || s === "failed" || s === "cancelled")) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const wallS = (Date.now() - t0) / 1000;
    for (const id of ids) {
      const detail = (await api(base, "GET", `/api/runs/${id}`)).json;
      if (detail.status !== "succeeded") {
        process.stderr.write(`run ${id} ${detail.status}: ${JSON.stringify(detail.stages?.[0]?.events?.at(-1) ?? detail).slice(0, 600)}\n`);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 400));
    const el = JSON.parse(readFileSync(probeFile, "utf8")) as { p50_ms: number; p99_ms: number; max_ms: number };
    return {
      mode,
      stages,
      ok: statuses.filter((s) => s === "succeeded").length,
      wallS,
      hostMbMax: Math.max(...memHost),
      totalMbMax: Math.max(...memTotal),
      elP50: el.p50_ms,
      elP99: el.p99_ms,
      elMax: el.max_ms,
      healthP50: percentile(health, 50),
      healthP99: percentile(health, 99),
    };
  } finally {
    host.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 1000));
    if (host.exitCode === null) host.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

const fake = await startFakeModel();
const cells: Cell[] = [];
try {
  for (const stages of counts) {
    for (const mode of modes) {
      process.stderr.write(`measuring ${mode} x${stages}...\n`);
      cells.push(await measure(mode, stages, fake.port));
    }
  }
} finally {
  fake.server.close();
}

if (asJson) {
  console.log(JSON.stringify(cells, null, 2));
} else {
  const f = (n: number, d = 1) => n.toFixed(d);
  console.log("| stages | mode | succeeded | wall s | Host RSS max MB | Host + workers RSS max MB | loop delay p50 ms | loop delay p99 ms | loop delay max ms | health p50 ms | health p99 ms |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const c of cells) {
    console.log(`| ${c.stages} | ${c.mode} | ${c.ok}/${c.stages} | ${f(c.wallS)} | ${f(c.hostMbMax, 0)} | ${f(c.totalMbMax, 0)} | ${f(c.elP50)} | ${f(c.elP99)} | ${f(c.elMax)} | ${f(c.healthP50)} | ${f(c.healthP99)} |`);
  }
}
