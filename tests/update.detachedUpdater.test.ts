import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { resolveCliHelp } from "../src/cli.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens } from "../src/server/controlToken.js";
import { startMcpServer } from "../src/server/mcpHost.js";
import { newUpdateId, readUpdateJournal, updateLockExists, viewsFromJournal, writeUpdateJournal, type UpdateJournal } from "../src/update/journal.js";
import { copyUpdaterScript } from "../src/update/productionExecutor.js";
import { UpdateService } from "../src/update/updateService.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { freePort } from "./helpers/freePort.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const parentScript = path.join(root, "tests", "helpers", "updateHandoffParent.ts");
const updaterSource = path.join(root, "src", "update", "detachedUpdater.mjs");

const homes: string[] = [];
const children: ChildProcess[] = [];

const FAKE_NPM = `
const fs = require("node:fs");
const path = require("node:path");
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function entryDir(prefix) {
  if (process.platform === "win32") return path.join(prefix, "node_modules", "stageflow", "dist");
  return path.join(prefix, "lib", "node_modules", "stageflow", "dist");
}
async function main() {
  if (process.env.SF_UPDATE_NPM_PID_FILE) fs.writeFileSync(process.env.SF_UPDATE_NPM_PID_FILE, String(process.pid));
  const args = process.argv.slice(2);
  if (process.env.SF_UPDATE_NPM_CALLS) {
    fs.appendFileSync(process.env.SF_UPDATE_NPM_CALLS, JSON.stringify({ args }) + "\\n");
  }
  if (process.env.SF_UPDATE_NPM_LOG && !fs.existsSync(process.env.SF_UPDATE_NPM_LOG)) {
    fs.writeFileSync(process.env.SF_UPDATE_NPM_LOG, JSON.stringify({
      args,
      script: process.argv[1],
      execPath: process.execPath,
      doNotTrack: process.env.DO_NOT_TRACK || "",
      openui: process.env.OPENUI_TELEMETRY_DISABLED || "",
      notifier: process.env.npm_config_update_notifier || "",
    }) + "\\n");
  }
  if (process.env.SF_UPDATE_NPM_LEAK) process.stdout.write(process.env.SF_UPDATE_NPM_LEAK + "\\n");
  const spec = args.find((arg) => arg.indexOf("stageflow@") === 0) || "";
  const requested = spec.slice("stageflow@".length);
  const preferOffline = args.indexOf("--prefer-offline") >= 0;
  const fromVersion = (process.env.SF_UPDATE_FROM_VERSION || "").trim();
  if (preferOffline || (fromVersion !== "" && requested === fromVersion)) {
    const rollbackMode = process.env.SF_UPDATE_ROLLBACK_NPM || "ok";
    if (rollbackMode === "fail" || (rollbackMode === "offline-fail" && preferOffline)) {
      process.stderr.write("rollback install failed\\n");
      process.exit(1);
    }
    const prefixFlag = args.indexOf("--prefix");
    const prefix = prefixFlag >= 0 ? args[prefixFlag + 1] : "";
    if (!prefix) process.exit(1);
    const dest = entryDir(prefix);
    fs.mkdirSync(dest, { recursive: true });
    if (!process.env.SF_UPDATE_HOST_TEMPLATE) process.exit(1);
    fs.copyFileSync(process.env.SF_UPDATE_HOST_TEMPLATE, path.join(dest, "cli.js"));
    fs.writeFileSync(path.join(dest, "version.txt"), requested + "\\n");
    process.stdout.write("npm-ok\\n");
    process.exit(0);
  }
  const mode = process.env.SF_UPDATE_NPM_MODE || "ok";
  if (mode === "hold") {
    if (process.env.SF_UPDATE_NPM_STARTED) fs.writeFileSync(process.env.SF_UPDATE_NPM_STARTED, "1");
    const release = process.env.SF_UPDATE_NPM_RELEASE;
    const deadline = Date.now() + 20000;
    while (!release || !fs.existsSync(release)) {
      if (Date.now() > deadline) process.exit(1);
      await sleep(20);
    }
  }
  if (mode === "fail") {
    process.stderr.write("install failed\\n");
    process.exit(1);
  }
  const prefixFlag = args.indexOf("--prefix");
  const prefix = prefixFlag >= 0 ? args[prefixFlag + 1] : "";
  if (process.env.SF_UPDATE_DELETE_DIR) fs.rmSync(process.env.SF_UPDATE_DELETE_DIR, { recursive: true, force: true });
  if (!prefix) process.exit(1);
  const dest = entryDir(prefix);
  fs.mkdirSync(dest, { recursive: true });
  if (!process.env.SF_UPDATE_HOST_TEMPLATE) process.exit(1);
  fs.copyFileSync(process.env.SF_UPDATE_HOST_TEMPLATE, path.join(dest, "cli.js"));
  fs.writeFileSync(path.join(dest, "version.txt"), (process.env.SF_UPDATE_INSTALLED_VERSION || "").trim() + "\\n");
  process.stdout.write("npm-ok\\n");
  process.exit(0);
}
main();
`;

const FAKE_HOST = `
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const args = process.argv.slice(2);
function opt(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}
const versionFile = path.join(path.dirname(process.argv[1]), "version.txt");
if (args[0] === "--version") {
  const delay = Number(process.env.SF_UPDATE_VERSION_DELAY_MS || "0");
  const show = () => {
    try {
      process.stdout.write(fs.readFileSync(versionFile, "utf8").trim() + "\\n");
      process.exit(0);
    } catch (err) {
      process.exit(1);
    }
  };
  if (delay > 0) setTimeout(show, delay);
  else show();
} else if (args[0] === "internal" && args[1] === "native-check") {
  if (process.env.SF_UPDATE_NATIVE_MARK) fs.writeFileSync(process.env.SF_UPDATE_NATIVE_MARK, "1");
  if (process.env.SF_UPDATE_NATIVE_CHECK === "fail") process.exit(1);
  process.stdout.write("ok\\n");
  process.exit(0);
} else if (args[0] === "restore") {
  const home = process.env.STAGEFLOW_HOME;
  if (!home) process.exit(1);
  if (process.env.SF_UPDATE_RESTORE_FAIL === "1") {
    process.stderr.write("restore failed\\n");
    process.exit(1);
  }
  let file;
  for (const arg of args.slice(1)) {
    if (!arg.startsWith("-")) { file = arg; break; }
  }
  if (!file || args.indexOf("--force") < 0) process.exit(1);
  fs.copyFileSync(file, path.join(home, "state.db"));
  const at = Date.now();
  fs.writeFileSync(path.join(home, "restore-at"), String(at));
  fs.appendFileSync(path.join(home, "lifecycle.jsonl"), JSON.stringify({ event: "restore", at }) + "\\n");
  if (args.indexOf("--json") >= 0) process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
} else {
  const port = Number(opt("--port"));
  const home = opt("--home");
  if (!home || !Number.isFinite(port) || port <= 0) process.exit(1);
  fs.writeFileSync(path.join(home, "host.pid"), String(process.pid));
  if (process.env.SF_UPDATE_SENTINEL) {
    fs.writeFileSync(path.join(home, "sentinel-received.txt"), process.env.SF_UPDATE_SENTINEL);
  }
  const lockPath = path.join(home, "host.lock");
  if (fs.existsSync(lockPath)) {
    try {
      const body = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (typeof body.pid === "number" && body.pid !== process.pid && pidAlive(body.pid)) process.exit(1);
    } catch (err) {}
    try { fs.unlinkSync(lockPath); } catch (err) {}
  }
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, hostname: os.hostname(), startedAt: new Date().toISOString() }));
  const version = fs.readFileSync(versionFile, "utf8").trim();
  const fromVersion = (process.env.SF_UPDATE_FROM_VERSION || "").trim();
  const rollbackHost = fromVersion !== "" && version === fromVersion;
  fs.appendFileSync(path.join(home, "lifecycle.jsonl"), JSON.stringify({ event: "serve", version, at: Date.now() }) + "\\n");
  if (!rollbackHost && process.env.SF_UPDATE_DB_MARKER) {
    fs.writeFileSync(path.join(home, "state.db"), process.env.SF_UPDATE_DB_MARKER);
  }
  const never = !rollbackHost && args.includes("--never-ready");
  const readyAfter = rollbackHost ? 0 : Number(opt("--ready-after-ms") || "0");
  const started = Date.now();
  const progressMs = Number(opt("--progress-ms") || "0");
  const progressFile = process.env.STAGEFLOW_UPDATE_PROGRESS_FILE;
  let progressTimer;
  let migration = 0;
  function writeProgress() {
    if (!progressFile) return;
    migration += 1;
    const tmp = progressFile + "." + process.pid + ".tmp";
    fs.mkdirSync(path.dirname(progressFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), migration }) + "\\n");
    fs.renameSync(tmp, progressFile);
  }
  if (progressMs > 0) writeProgress();
  const exitWhen = rollbackHost ? undefined : opt("--exit-when-healthy");
  let sawReady = false;
  let sawLive = false;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    let status = 200;
    let body;
    if (pathname === "/livez") {
      body = { ok: true, status: "live", service: "stageflow", version };
      sawLive = true;
    } else if (pathname === "/readyz") {
      const ready = !never && Date.now() - started >= readyAfter;
      status = ready ? 200 : 503;
      body = { ready };
      if (ready) sawReady = true;
    } else {
      status = 404;
      body = { ready: false };
    }
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), connection: "close" });
    res.end(payload, () => {
      if (exitWhen !== undefined && sawReady && sawLive) setTimeout(() => shutdown(Number(exitWhen)), 100);
    });
  });
  function shutdown(code) {
    if (progressTimer) clearInterval(progressTimer);
    try { fs.unlinkSync(lockPath); } catch (err) {}
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 200).unref();
  }
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  server.on("error", () => process.exit(1));
  server.listen(port, "127.0.0.1", () => {
    const marker = opt("--marker");
    if (marker) console.log(marker);
    if (progressMs > 0 && progressFile) {
      progressTimer = setInterval(writeProgress, progressMs);
    }
    const exitAfter = rollbackHost ? 0 : Number(opt("--exit-after-ms") || "0");
    if (exitAfter > 0) setTimeout(() => shutdown(Number(opt("--exit-code") || "1")), exitAfter);
  });
}
`;

function killPid(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

function sweep(home: string): void {
  const pidFile = path.join(home, "host.pid");
  if (existsSync(pidFile)) killPid(Number(readFileSync(pidFile, "utf8")));
  const npmPid = path.join(home, "npm.pid");
  if (existsSync(npmPid)) killPid(Number(readFileSync(npmPid, "utf8")));
  const lock = path.join(home, "host.lock");
  if (existsSync(lock)) {
    try { killPid((JSON.parse(readFileSync(lock, "utf8")) as { pid?: number }).pid); } catch { /* ignore */ }
  }
  const updates = path.join(home, "updates");
  if (!existsSync(updates)) return;
  for (const name of readdirSync(updates)) {
    const journalPath = path.join(updates, name, "journal.json");
    if (!existsSync(journalPath)) continue;
    try { killPid((JSON.parse(readFileSync(journalPath, "utf8")) as { updaterPid?: number }).updaterPid); } catch { /* ignore */ }
  }
}

afterEach(() => {
  for (const home of homes) sweep(home);
  homes.length = 0;
  for (const child of children) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  children.length = 0;
});

function installedCli(prefix: string): string {
  if (process.platform === "win32") return path.join(prefix, "node_modules", "stageflow", "dist", "cli.js");
  return path.join(prefix, "lib", "node_modules", "stageflow", "dist", "cli.js");
}

function packageDir(prefix: string): string {
  return path.dirname(path.dirname(installedCli(prefix)));
}

type FixtureOptions = {
  mode?: "attached" | "detached";
  npmMode?: string;
  installedVersion?: string;
  toVersion?: string;
  holdLock?: boolean;
  readyAfterMs?: number;
  progressMs?: number;
  neverReady?: boolean;
  exitWhenHealthy?: number;
  exitAfterMs?: number;
  exitCode?: number;
  marker?: string;
  healthBaseMs?: string;
  healthCapMs?: string;
  installTimeoutMs?: string;
  versionDelayMs?: string;
  deletePackage?: boolean;
  rollbackNpm?: string;
  fromVersion?: string;
  dbMarker?: string;
  restoreFail?: boolean;
  restart?: boolean;
  action?: "apply" | "rollback";
};

type Fixture = {
  home: string;
  updateDir: string;
  updateId: string;
  prefix: string;
  port: number;
  sentinel: string;
  env: NodeJS.ProcessEnv;
  releaseFile: string;
};

async function setup(options: FixtureOptions = {}): Promise<Fixture> {
  const home = mkdtempSync(path.join(tmpdir(), "sf-update-"));
  homes.push(home);
  const updateId = newUpdateId();
  const updateDir = path.join(home, "updates", updateId);
  mkdirSync(updateDir, { recursive: true });
  const prefix = path.join(home, "prefix");
  const port = await freePort();
  const sentinel = `sf-sentinel-${randomBytes(8).toString("hex")}`;
  const toVersion = options.toVersion ?? "9.9.9";
  const fromVersion = options.fromVersion ?? "0.1.0";
  const fakeNode = path.join(home, "fake-node", "bin", "node");
  const npmCli = path.join(home, "fake-node", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const decoyDir = path.join(home, "decoy");
  mkdirSync(path.dirname(fakeNode), { recursive: true });
  mkdirSync(path.dirname(npmCli), { recursive: true });
  mkdirSync(decoyDir, { recursive: true });
  writeFileSync(fakeNode, "");
  writeFileSync(npmCli, FAKE_NPM);
  writeFileSync(path.join(decoyDir, "npm"), "#!/bin/sh\nprintf '%s\\n' used >> \"$SF_UPDATE_DECOY_FILE\"\n", { mode: 0o755 });
  chmodSync(path.join(decoyDir, "npm"), 0o755);
  const template = path.join(home, "fake-host.cjs");
  writeFileSync(template, FAKE_HOST);
  const pkg = packageDir(prefix);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "poison.mjs"), "throw new Error('imported poison');\n");
  writeFileSync(path.join(pkg, "detachedUpdater.mjs"), readFileSync(updaterSource));
  const hostArgs = [process.execPath, installedCli(prefix), "--port", String(port), "--home", home];
  if (options.marker) hostArgs.push("--marker", options.marker);
  if (options.readyAfterMs !== undefined) hostArgs.push("--ready-after-ms", String(options.readyAfterMs));
  if (options.progressMs !== undefined) hostArgs.push("--progress-ms", String(options.progressMs));
  if (options.neverReady) hostArgs.push("--never-ready");
  if (options.exitWhenHealthy !== undefined) hostArgs.push("--exit-when-healthy", String(options.exitWhenHealthy));
  if (options.exitAfterMs !== undefined) hostArgs.push("--exit-after-ms", String(options.exitAfterMs));
  if (options.exitCode !== undefined) hostArgs.push("--exit-code", String(options.exitCode));
  const now = new Date().toISOString();
  const backupPath = path.join(updateDir, "backup.tar.gz");
  const backupBody = "db-before-update\n";
  writeFileSync(backupPath, backupBody);
  writeFileSync(path.join(home, "state.db"), backupBody);
  const journal: UpdateJournal = {
    updateId,
    fromVersion,
    toVersion,
    installMethod: "npm-global",
    step: "handing_off",
    launch: {
      argv: hostArgs,
      cwd: home,
      mode: options.mode ?? "detached",
      hostUrl: `http://127.0.0.1:${port}`,
    },
    backupPath,
    ...(options.restart === false ? { restart: false as const } : {}),
    ...(options.action === "rollback" ? { action: "rollback" as const } : {}),
    globalPrefix: prefix,
    updaterPid: null,
    startedAt: now,
    updatedAt: now,
    outcome: null,
  };
  writeUpdateJournal(home, journal);
  writeFileSync(path.join(home, "update.lock"), `${JSON.stringify({ updateId, pid: process.pid, startedAt: now })}\n`);
  if (options.holdLock) {
    writeFileSync(path.join(home, "host.lock"), JSON.stringify({
      pid: process.pid,
      hostname: "test",
      startedAt: now,
    }));
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  const releaseFile = path.join(home, "npm-release");
  Object.assign(env, {
    SF_UPDATE_NODE_PATH: fakeNode,
    SF_UPDATE_SENTINEL: sentinel,
    SF_UPDATE_NPM_MODE: options.npmMode ?? "ok",
    SF_UPDATE_NPM_LOG: path.join(home, "npm-log.json"),
    SF_UPDATE_NPM_PID_FILE: path.join(home, "npm.pid"),
    SF_UPDATE_NPM_STARTED: path.join(home, "npm-started"),
    SF_UPDATE_NPM_RELEASE: releaseFile,
    SF_UPDATE_HOST_TEMPLATE: template,
    SF_UPDATE_INSTALLED_VERSION: options.installedVersion ?? toVersion,
    SF_UPDATE_NATIVE_MARK: path.join(home, "native-check-ran"),
    SF_UPDATE_DECOY_FILE: path.join(home, "decoy-used"),
    SF_UPDATE_HEALTH_BASE_MS: options.healthBaseMs ?? "5000",
    SF_UPDATE_HEALTH_CAP_MS: options.healthCapMs ?? "20000",
    SF_UPDATE_POLL_MS: "20",
    SF_UPDATE_LOCK_WAIT_MS: "8000",
    SF_UPDATE_INSTALL_TIMEOUT_MS: options.installTimeoutMs ?? "20000",
    SF_UPDATE_FROM_VERSION: fromVersion,
    SF_UPDATE_NPM_CALLS: path.join(home, "npm-calls.jsonl"),
    SF_UPDATE_ROLLBACK_NPM: options.rollbackNpm ?? "ok",
    STAGEFLOW_HOME: home,
    PATH: `${decoyDir}${path.delimiter}${env.PATH ?? ""}`,
  });
  if (options.dbMarker) env.SF_UPDATE_DB_MARKER = options.dbMarker;
  if (options.restoreFail) env.SF_UPDATE_RESTORE_FAIL = "1";
  if (options.versionDelayMs) env.SF_UPDATE_VERSION_DELAY_MS = options.versionDelayMs;
  if (options.deletePackage) env.SF_UPDATE_DELETE_DIR = pkg;
  return { home, updateDir, updateId, prefix, port, sentinel, env, releaseFile };
}

function spawnUpdater(fixture: Fixture, capture?: { chunks: string[] }): ChildProcess {
  const script = copyUpdaterScript(fixture.updateDir);
  const child = spawn(process.execPath, [script], {
    cwd: fixture.updateDir,
    env: fixture.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  if (capture) {
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { capture.chunks.push(chunk); });
    child.stderr?.on("data", (chunk: string) => { capture.chunks.push(chunk); });
  } else {
    child.stdout?.resume();
    child.stderr?.resume();
  }
  return child;
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => resolve(code));
  });
}

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${label} timed out`);
}

async function assertRolledBack(fixture: Fixture, child: ChildProcess, code: string, step: string): Promise<void> {
  expect(await exited(child)).toBe(1);
  const journal = journalOf(fixture);
  expect(journal?.step).toBe("rolled_back");
  expect(journal?.outcome).toMatchObject({ status: "rolled_back", code, step });
  expect(updateLockExists(fixture.home)).toBe(false);
  const fromVersion = journal?.fromVersion ?? "";
  await waitFor("old host", async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${fixture.port}/livez`);
      if (!res.ok) return false;
      const body = await res.json() as { version?: string };
      return body.version === fromVersion;
    } catch {
      return false;
    }
  });
}

function journalOf(fixture: Fixture): UpdateJournal | null {
  return readUpdateJournal(fixture.home, fixture.updateId);
}

function stepLines(fixture: Fixture): string[] {
  const file = path.join(fixture.updateDir, "update.log");
  if (!existsSync(file)) return [];
  return [...readFileSync(file, "utf8").matchAll(/^step (\S+)/gm)].map((match) => match[1] ?? "");
}

function filesContaining(dir: string, needle: string): string[] {
  if (!existsSync(dir)) return [];
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) hits.push(...filesContaining(full, needle));
    else if (readFileSync(full).includes(needle)) hits.push(full);
  }
  return hits;
}

describe("detached updater", () => {
  it("imports nothing but node built-ins", () => {
    const text = readFileSync(updaterSource, "utf8");
    expect(text).not.toMatch(/from\s+["'](?!node:)/);
    expect(text).not.toMatch(/import\s*\(\s*["'](?!node:)/);
    expect(text).not.toMatch(/\brequire\s*\(/);
  });

  it("reaches succeeded after the package directory is replaced", async () => {
    const fixture = await setup({
      npmMode: "hold",
      holdLock: true,
      deletePackage: true,
      versionDelayMs: "300",
      readyAfterMs: 1200,
      progressMs: 80,
      healthBaseMs: "400",
      healthCapMs: "20000",
    });
    const seen = new Set<string>();
    const watch = setInterval(() => {
      const step = journalOf(fixture)?.step;
      if (step) seen.add(step);
    }, 15);
    const child = spawnUpdater(fixture);
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(journalOf(fixture)?.step).not.toBe("installing");
      expect(existsSync(path.join(fixture.home, "npm-started"))).toBe(false);
      rmSync(path.join(fixture.home, "host.lock"), { force: true });
      await waitFor("installing", () => journalOf(fixture)?.step === "installing");
      await waitFor("npm started", () => existsSync(path.join(fixture.home, "npm-started")));
      writeFileSync(fixture.releaseFile, "1");
      expect(await exited(child)).toBe(0);
      const journal = journalOf(fixture);
      expect(journal?.step).toBe("succeeded");
      expect(journal?.outcome).toEqual({ status: "succeeded", code: null, step: "succeeded" });
      expect(updateLockExists(fixture.home)).toBe(false);
      expect(seen.has("installing")).toBe(true);
      expect(stepLines(fixture)).toEqual(["installing", "verifying", "restarting", "health_check", "succeeded"]);
      expect(existsSync(path.join(packageDir(fixture.prefix), "poison.mjs"))).toBe(false);
      expect(existsSync(installedCli(fixture.prefix))).toBe(true);
      expect(existsSync(path.join(fixture.home, "decoy-used"))).toBe(false);
      expect(existsSync(path.join(fixture.home, "native-check-ran"))).toBe(true);
      expect(readFileSync(path.join(fixture.home, "sentinel-received.txt"), "utf8")).toBe(fixture.sentinel);
      expect(filesContaining(fixture.updateDir, fixture.sentinel)).toEqual([]);
      const npmLog = JSON.parse(readFileSync(path.join(fixture.home, "npm-log.json"), "utf8")) as {
        args: string[];
        script: string;
        execPath: string;
        doNotTrack: string;
        openui: string;
        notifier: string;
      };
      expect(npmLog.execPath).toBe(process.execPath);
      expect(npmLog.script).toBe(path.join(fixture.home, "fake-node", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
      expect(npmLog.args).toEqual([
        "install",
        "-g",
        "--prefix",
        fixture.prefix,
        "stageflow@9.9.9",
        "--no-audit",
        "--no-fund",
      ]);
      expect(npmLog.doNotTrack).toBe("1");
      expect(npmLog.openui).toBe("1");
      expect(npmLog.notifier).toBe("false");
    } finally {
      clearInterval(watch);
    }
  }, 60_000);

  it("rolls back when the installed version is wrong and serves the old version", async () => {
    const fixture = await setup({ installedVersion: "0.0.1" });
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_verify_failed", "verifying");
    expect(stepLines(fixture)).not.toContain("restarting");
    expect(stepLines(fixture)).toContain("rolling_back");
  });

  it("rolls back when npm exits non-zero and serves the old version", async () => {
    const fixture = await setup({ npmMode: "fail" });
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_install_failed", "installing");
    expect(stepLines(fixture)).not.toContain("verifying");
    const calls = readFileSync(path.join(fixture.home, "npm-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[] });
    expect(calls[0]?.args).not.toContain("--prefer-offline");
    expect(calls[1]?.args).toContain("--prefer-offline");
    expect(calls[1]?.args).toContain("stageflow@0.1.0");
    expect(calls).toHaveLength(2);
  });

  it("rolls back when npm hangs past the timeout and does not leave npm running", async () => {
    const fixture = await setup({ npmMode: "hold", installTimeoutMs: "400" });
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_install_failed", "installing");
    expect(stepLines(fixture)).not.toContain("verifying");
    const npmPid = Number(readFileSync(path.join(fixture.home, "npm.pid"), "utf8"));
    let alive = true;
    try { process.kill(npmPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });

  it("extends the health check while progress is reported and times out without it", async () => {
    const extended = await setup({
      neverReady: true,
      progressMs: 100,
      healthBaseMs: "1500",
      healthCapMs: "5000",
    });
    const extendedChild = spawnUpdater(extended);
    await waitFor("extended health", () => journalOf(extended)?.step === "health_check");
    const extendedAt = Date.now();
    await assertRolledBack(extended, extendedChild, "update_health_timeout", "health_check");
    expect(Date.now() - extendedAt).toBeGreaterThan(3000);

    const stuck = await setup({
      neverReady: true,
      healthBaseMs: "300",
      healthCapMs: "400",
    });
    const stuckChild = spawnUpdater(stuck);
    await assertRolledBack(stuck, stuckChild, "update_health_timeout", "health_check");
  }, 30_000);

  it.each([
    ["BAD_CONFIG", 3],
    ["STORE_NEWER", 4],
    ["CRASH", 1],
  ])("rolls back when the new host exits %s (%i)", async (_name, code) => {
    const fixture = await setup({ neverReady: true, exitAfterMs: 200, exitCode: code, healthBaseMs: "5000" });
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_start_failed", "health_check");
  });

  it("defers SIGINT until the install finishes, then stops without restarting", async () => {
    const fixture = await setup({ npmMode: "hold" });
    const child = spawnUpdater(fixture);
    await waitFor("npm started", () => existsSync(path.join(fixture.home, "npm-started")));
    child.kill("SIGINT");
    writeFileSync(fixture.releaseFile, "1");
    expect(await exited(child)).toBe(130);
    expect(journalOf(fixture)?.outcome).toMatchObject({ status: "failed", code: "update_interrupted", step: "installing" });
    expect(readFileSync(path.join(fixture.updateDir, "update.log"), "utf8")).toContain("stopping without restart");
    expect(stepLines(fixture)).not.toContain("restarting");
    expect(stepLines(fixture)).not.toContain("rolling_back");
    expect(existsSync(path.join(fixture.home, "sentinel-received.txt"))).toBe(false);
    expect(updateLockExists(fixture.home)).toBe(false);
  });

  it("keeps stdio in attached mode and propagates the updater exit code", async () => {
    const fixture = await setup({
      mode: "attached",
      marker: "attached-stdio-marker",
      exitWhenHealthy: 7,
      healthBaseMs: "8000",
      healthCapMs: "12000",
    });
    const child = spawn(process.execPath, [tsxCli, parentScript, fixture.updateDir], {
      cwd: root,
      env: fixture.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { output += chunk; });
    child.stderr?.on("data", (chunk: string) => { output += chunk; });
    expect(await exited(child)).toBe(7);
    expect(output).toContain("attached-stdio-marker");
    expect(existsSync(path.join(fixture.updateDir, "host-stopped"))).toBe(true);
    expect(journalOf(fixture)?.step).toBe("succeeded");
  }, 120_000);

  it("detaches the updater, writes the update log, and lets the host exit 0", async () => {
    const fixture = await setup({ mode: "detached" });
    const child = spawn(process.execPath, [tsxCli, parentScript, fixture.updateDir], {
      cwd: root,
      env: fixture.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    expect(await exited(child)).toBe(0);
    expect(existsSync(path.join(fixture.updateDir, "host-stopped"))).toBe(true);
    await waitFor("succeeded", () => journalOf(fixture)?.step === "succeeded");
    // The journal step is written before the log line, so wait for the line too.
    const logPath = path.join(fixture.updateDir, "update.log");
    await waitFor("update log", () => existsSync(logPath) && readFileSync(logPath, "utf8").includes("step succeeded"), 5_000);
  }, 20_000);

  it("loads native modules without opening the store", async () => {
    const help = resolveCliHelp(["node", "sf", "--help"]);
    expect(help?.text ?? "").not.toContain("native-check");
    const home = mkdtempSync(path.join(tmpdir(), "sf-native-"));
    homes.push(home);
    const child = spawn(process.execPath, [tsxCli, path.join(root, "src", "cli.ts"), "internal", "native-check"], {
      cwd: root,
      env: { ...process.env, STAGEFLOW_HOME: home },
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.push(child);
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { output += chunk; });
    expect(await exited(child)).toBe(0);
    expect(output.trim()).toBe("ok");
    expect(existsSync(path.join(home, "state.db"))).toBe(false);
  }, 60_000);

  it("restores the database before the old host starts", async () => {
    const marker = "migrated-marker";
    const fixture = await setup({
      neverReady: true,
      exitAfterMs: 150,
      exitCode: 1,
      dbMarker: marker,
      healthBaseMs: "5000",
    });
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_start_failed", "health_check");
    expect(readFileSync(path.join(fixture.home, "state.db"), "utf8")).toBe("db-before-update\n");
    expect(readFileSync(path.join(fixture.home, "state.db"), "utf8")).not.toContain(marker);
    const log = readFileSync(path.join(fixture.updateDir, "update.log"), "utf8");
    const restoreAt = log.indexOf("rollback restore");
    const relaunchAt = log.indexOf("rollback relaunch");
    expect(restoreAt).toBeGreaterThan(-1);
    expect(relaunchAt).toBeGreaterThan(restoreAt);
    const events = readFileSync(path.join(fixture.home, "lifecycle.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; version?: string; at: number });
    const restore = events.find((event) => event.event === "restore");
    const oldServe = events.filter((event) => event.event === "serve" && event.version === "0.1.0");
    expect(restore).toBeDefined();
    expect(oldServe.length).toBeGreaterThan(0);
    expect(oldServe.every((event) => event.at >= (restore?.at ?? Number.POSITIVE_INFINITY))).toBe(true);
    expect(events.some((event) => event.event === "serve" && event.version === "9.9.9" && event.at < (restore?.at ?? 0))).toBe(true);
  });

  it("ends failed_manual when the rollback reinstall fails and prints both commands", async () => {
    const fixture = await setup({ npmMode: "fail", rollbackNpm: "fail", mode: "attached" });
    const capture = { chunks: [] as string[] };
    const child = spawnUpdater(fixture, capture);
    expect(await exited(child)).toBe(1);
    const journal = journalOf(fixture);
    expect(journal?.step).toBe("failed_manual");
    expect(journal?.outcome).toMatchObject({
      status: "failed_manual",
      code: "update_rollback_failed",
      step: "installing",
      failedAt: { code: "update_install_failed", step: "installing" },
    });
    const install = "npm install -g stageflow@0.1.0";
    const restore = `sf restore ${journal?.backupPath}`;
    const log = readFileSync(path.join(fixture.updateDir, "update.log"), "utf8");
    expect(log).toContain(install);
    expect(log).toContain(restore);
    const output = capture.chunks.join("");
    expect(output).toContain(install);
    expect(output).toContain(restore);
    expect(updateLockExists(fixture.home)).toBe(false);
    const view = viewsFromJournal(journal);
    expect(view.lastOutcome?.recoveryInstructions).toContain(install);
    expect(view.lastOutcome?.recoveryInstructions).toContain(restore);
    expect(view.lastOutcome?.failedAt).toMatchObject({ code: "update_install_failed", step: "installing" });
  });

  it("scrubs sentinel secrets and npm auth forms out of the update log", async () => {
    const fixture = await setup({ npmMode: "fail" });
    const secret = "sentinel-secret-value";
    fixture.env.NPM_TOKEN = secret;
    fixture.env.SF_UPDATE_NPM_LEAK = [
      `leaked ${secret} end`,
      "_authToken=npm-auth-token-value",
      "_auth=npm-auth-basic",
      "//registry.npmjs.org/:_password=npm-password-value",
      "Authorization: Bearer npm-bearer-value",
      "https://builder:npm-url-password@registry.npmjs.org/stageflow",
    ].join(" ");
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_install_failed", "installing");
    const log = readFileSync(path.join(fixture.updateDir, "update.log"), "utf8");
    expect(log).not.toContain(secret);
    expect(log).not.toContain("npm-auth-token-value");
    expect(log).not.toContain("npm-auth-basic");
    expect(log).not.toContain("npm-password-value");
    expect(log).not.toContain("npm-bearer-value");
    expect(log).not.toContain("npm-url-password");
    expect(log).toContain("[REDACTED]");
  });

  it("keeps the newest rollback backups apart from cancelled attempts, and the current one", async () => {
    const fixture = await setup();
    const succeeded = { status: "succeeded" as const, code: null, step: "succeeded" };
    const cancelled = { status: "cancelled" as const, code: null, step: "draining" };
    const stamps = [
      ["upd_ok_a", "2020-01-01T00:00:00.000Z", succeeded],
      ["upd_ok_b", "2020-01-02T00:00:00.000Z", succeeded],
      ["upd_ok_c", "2020-01-03T00:00:00.000Z", succeeded],
      ["upd_cx_d", "2020-01-04T00:00:00.000Z", cancelled],
      ["upd_cx_e", "2020-01-05T00:00:00.000Z", cancelled],
      ["upd_cx_f", "2020-01-06T00:00:00.000Z", cancelled],
      ["upd_cx_g", "2020-01-07T00:00:00.000Z", cancelled],
    ] as const;
    for (const [id, startedAt, outcome] of stamps) {
      const dir = path.join(fixture.home, "updates", id);
      mkdirSync(dir, { recursive: true });
      writeUpdateJournal(fixture.home, {
        ...(journalOf(fixture) as UpdateJournal),
        updateId: id,
        startedAt,
        updatedAt: startedAt,
        step: outcome.status,
        backupPath: path.join(dir, "backup.tar.gz"),
        outcome,
      });
    }
    const child = spawnUpdater(fixture);
    expect(await exited(child)).toBe(0);
    const names = readdirSync(path.join(fixture.home, "updates")).sort();
    expect(names).toEqual([fixture.updateId, "upd_ok_b", "upd_ok_c", "upd_cx_e", "upd_cx_f", "upd_cx_g"].sort());
  });

  it("reports the failed step on GET /api/update after rolling back", async () => {
    const fixture = await setup({ npmMode: "fail" });
    const child = spawnUpdater(fixture);
    await assertRolledBack(fixture, child, "update_install_failed", "installing");
    const token = "c".repeat(32);
    const probe: InstallDescriptor = {
      method: "npm-global",
      capability: { kind: "auto" },
      packageDir: "/pkg",
      globalPrefix: fixture.prefix,
    };
    await withIsolatedHome(async () => {
      const service = new UpdateService({
        homeDir: fixture.home,
        currentVersion: "0.1.0",
        probe: () => probe,
        skipSchedule: true,
        isPidAlive: () => false,
      });
      const store = createRunStore({ rootDir: globalStageflowHome(), openerMode: "migrate" });
      const started = await startMcpServer({
        agent: scriptedFakeAgent([]),
        cwd: fixture.home,
        rootDir: fixture.home,
        store,
        port: 0,
        mcpStateless: true,
        controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: token }),
        updateService: service,
      });
      try {
        const res = await fetch(`${started.url}/api/update`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const body = await res.json() as {
          lastOutcome?: { status?: string; code?: string; step?: string; recoveryInstructions?: string };
        };
        expect(res.status).toBe(200);
        expect(body.lastOutcome).toMatchObject({
          status: "rolled_back",
          code: "update_install_failed",
          step: "installing",
        });
        expect(body.lastOutcome?.recoveryInstructions).toContain("rolled back to 0.1.0");
        expect(body.lastOutcome?.recoveryInstructions).toContain("installing");
        expect(body.lastOutcome?.recoveryInstructions).toContain("update_install_failed");
      } finally {
        service.dispose();
        await new Promise<void>((resolve, reject) => {
          started.server.close((err) => (err ? reject(err) : resolve()));
        });
        await store.close();
      }
    });
  }, 60_000);

  it("skips restart and health when restart is false", async () => {
    const fixture = await setup({ restart: false });
    const child = spawnUpdater(fixture);
    expect(await exited(child)).toBe(0);
    const journal = journalOf(fixture);
    expect(journal?.step).toBe("succeeded");
    expect(journal?.restart).toBe(false);
    expect(journal?.outcome).toEqual({ status: "succeeded", code: null, step: "succeeded" });
    expect(stepLines(fixture)).toEqual(["installing", "verifying", "succeeded"]);
    expect(existsSync(path.join(fixture.home, "host.pid"))).toBe(false);
    expect(existsSync(path.join(fixture.home, "restore-at"))).toBe(false);
    expect(readFileSync(path.join(path.dirname(installedCli(fixture.prefix)), "version.txt"), "utf8").trim()).toBe("9.9.9");
    expect(updateLockExists(fixture.home)).toBe(false);
  });

  it("rolls back a restart-false install failure without relaunching", async () => {
    const fixture = await setup({ restart: false, npmMode: "fail", fromVersion: "1.4.2" });
    const child = spawnUpdater(fixture);
    expect(await exited(child)).toBe(1);
    const journal = journalOf(fixture);
    expect(journal?.step).toBe("rolled_back");
    expect(journal?.outcome).toMatchObject({
      status: "rolled_back",
      code: "update_install_failed",
      step: "installing",
    });
    expect(stepLines(fixture)).toEqual(["installing", "rolling_back", "rolled_back"]);
    expect(existsSync(path.join(fixture.home, "host.pid"))).toBe(false);
    expect(existsSync(path.join(fixture.home, "restore-at"))).toBe(true);
    expect(readFileSync(path.join(path.dirname(installedCli(fixture.prefix)), "version.txt"), "utf8").trim()).toBe("1.4.2");
    const calls = readFileSync(path.join(fixture.home, "npm-calls.jsonl"), "utf8");
    expect(calls).toContain("stageflow@9.9.9");
    expect(calls).toContain("stageflow@1.4.2");
    expect(calls).toContain("--prefer-offline");
  });

  it("reinstalls and restores in rollback-only mode without installing the target", async () => {
    const fixture = await setup({
      action: "rollback",
      restart: false,
      npmMode: "fail",
      fromVersion: "1.4.2",
    });
    const child = spawnUpdater(fixture);
    expect(await exited(child)).toBe(0);
    const journal = journalOf(fixture);
    expect(journal?.action).toBe("rollback");
    expect(journal?.step).toBe("rolled_back");
    expect(journal?.outcome).toEqual({ status: "rolled_back", code: null, step: "rolled_back" });
    expect(stepLines(fixture)).toEqual(["rolling_back", "rolled_back"]);
    expect(existsSync(path.join(fixture.home, "host.pid"))).toBe(false);
    expect(existsSync(path.join(fixture.home, "restore-at"))).toBe(true);
    expect(readFileSync(path.join(path.dirname(installedCli(fixture.prefix)), "version.txt"), "utf8").trim()).toBe("1.4.2");
    const calls = readFileSync(path.join(fixture.home, "npm-calls.jsonl"), "utf8");
    expect(calls).not.toContain("stageflow@9.9.9");
    expect(calls).toContain("stageflow@1.4.2");
  });
});
