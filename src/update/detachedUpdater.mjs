import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const updateDir = path.dirname(fileURLToPath(import.meta.url));
const homeDir = path.dirname(path.dirname(updateDir));
const logPath = path.join(updateDir, "update.log");
const progressPath = path.join(updateDir, "progress.json");
const pollMs = envMs("SF_UPDATE_POLL_MS", 200);

let journal = null;
let finishing = false;
let npmChild = null;
let hostChild = null;
let hostExit = null;

function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function log(line) {
  const text = line.endsWith("\n") ? line : `${line}\n`;
  try {
    fs.appendFileSync(logPath, text, { mode: 0o600 });
  } catch {
    // the log is best-effort; the journal is the state
  }
  if (journal?.launch?.mode === "attached") {
    try {
      process.stdout.write(text);
    } catch {
      // the terminal may already be gone
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function pidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function writeJournal() {
  const file = path.join(updateDir, "journal.json");
  const tmp = `${file}.${process.pid}.tmp`;
  const body = {
    updateId: journal.updateId,
    fromVersion: journal.fromVersion,
    toVersion: journal.toVersion,
    installMethod: journal.installMethod,
    step: journal.step,
    launch: {
      argv: [...journal.launch.argv],
      cwd: journal.launch.cwd,
      mode: journal.launch.mode,
      ...(typeof journal.launch.hostUrl === "string" && journal.launch.hostUrl !== ""
        ? { hostUrl: journal.launch.hostUrl }
        : {}),
    },
    backupPath: journal.backupPath ?? null,
    globalPrefix: journal.globalPrefix ?? null,
    updaterPid: journal.updaterPid ?? null,
    startedAt: journal.startedAt,
    updatedAt: new Date().toISOString(),
    outcome: journal.outcome
      ? { status: journal.outcome.status, code: journal.outcome.code, step: journal.outcome.step }
      : null,
  };
  fs.mkdirSync(updateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  journal = body;
}

function transition(step) {
  journal.step = step;
  writeJournal();
  log(`step ${step}`);
}

function releaseLock() {
  const file = path.join(homeDir, "update.lock");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed.updateId !== journal.updateId) return;
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function killPid(pid, signal) {
  if (typeof pid !== "number" || pid <= 0) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

function stopNpm() {
  if (npmChild?.pid === undefined) return;
  killPid(npmChild.pid, "SIGKILL");
}

function stopLaunchedHost() {
  if (hostChild?.pid === undefined) return;
  killPid(hostChild.pid, "SIGTERM");
}

// Ticket 08 replaces this with rollback. An operator interrupt uses stopWithoutRestart.
function failUpdate(code) {
  if (finishing) return;
  finishing = true;
  try { stopNpm(); } catch { /* still record the failure */ }
  try { stopLaunchedHost(); } catch { /* still record the failure */ }
  try {
    if (journal) {
      const failedStep = journal.step;
      journal.outcome = { status: "failed", code, step: failedStep };
      transition("failed");
      releaseLock();
    }
  } catch {
    // the process still has to end
  }
  log(`failed ${code}`);
  process.exit(1);
}

function stopWithoutRestart(signal) {
  if (finishing) return;
  finishing = true;
  log(`received ${signal} during install; stopping without restart`);
  try {
    const failedStep = journal.step;
    journal.outcome = { status: "failed", code: "update_interrupted", step: failedStep };
    transition("failed");
    releaseLock();
  } catch {
    // still exit
  }
  process.exit(signal === "SIGTERM" ? 143 : 130);
}

function resolveNpmCli() {
  const nodePath = process.env.SF_UPDATE_NODE_PATH || process.execPath;
  const binDir = path.dirname(nodePath);
  const root = path.dirname(binDir);
  const candidates = [
    path.join(root, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(binDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(root, "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("npm-cli.js not found next to the running Node");
}

function installedEntry(prefix) {
  if (process.platform === "win32") {
    return path.join(prefix, "node_modules", "stageflow", "dist", "cli.js");
  }
  return path.join(prefix, "lib", "node_modules", "stageflow", "dist", "cli.js");
}

function npmChildEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  env.DO_NOT_TRACK = "1";
  env.OPENUI_TELEMETRY_DISABLED = "1";
  delete env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
  env.npm_config_update_notifier = "false";
  return env;
}

function runCapture(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 16_000) stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16_000) stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      killPid(child.pid, "SIGKILL");
    }, timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function runInstall() {
  const npmCli = resolveNpmCli();
  const prefix = journal.globalPrefix;
  if (typeof prefix !== "string" || prefix === "") {
    return Promise.resolve({ code: 1, timedOut: false, output: "missing global prefix" });
  }
  const args = [
    npmCli,
    "install",
    "-g",
    "--prefix",
    prefix,
    `stageflow@${journal.toVersion}`,
    "--no-audit",
    "--no-fund",
  ];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: homeDir,
      env: npmChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    npmChild = child;
    let output = "";
    let timedOut = false;
    const take = (chunk) => {
      const text = String(chunk);
      if (output.length < 64_000) output += text;
      log(text.trimEnd());
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timeoutMs = envMs("SF_UPDATE_INSTALL_TIMEOUT_MS", 10 * 60 * 1000);
    const timer = setTimeout(() => {
      timedOut = true;
      log("install timed out");
      killPid(child.pid, "SIGKILL");
    }, timeoutMs);
    const finish = (code) => {
      clearTimeout(timer);
      npmChild = null;
      resolve({ code: code ?? 1, timedOut, output });
    };
    child.once("error", () => finish(1));
    child.once("close", (code) => finish(code ?? 1));
  });
}

function hostLockBlocks() {
  const file = path.join(homeDir, "host.lock");
  if (!fs.existsSync(file)) return false;
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof body.pid === "number" && pidAlive(body.pid)) return true;
    return false;
  } catch {
    return true;
  }
}

function childEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  env.STAGEFLOW_UPDATE_PROGRESS_FILE = progressPath;
  return env;
}

function readProgressAt() {
  try {
    const body = JSON.parse(fs.readFileSync(progressPath, "utf8"));
    return typeof body.at === "string" ? body.at : "";
  } catch {
    return "";
  }
}

async function probe(pathname) {
  const hostUrl = journal.launch.hostUrl;
  if (typeof hostUrl !== "string" || hostUrl === "") return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1000);
  try {
    const res = await fetch(new URL(pathname, hostUrl), { signal: ac.signal });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function waitExit(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

async function main() {
  const file = path.join(updateDir, "journal.json");
  journal = JSON.parse(fs.readFileSync(file, "utf8"));
  journal.updaterPid = process.pid;
  if (!journal.launch || !Array.isArray(journal.launch.argv)) {
    failUpdate("update_start_failed");
    return;
  }

  let deferredSignal = null;
  const onInstallSignal = (signal) => {
    deferredSignal = signal;
  };
  process.on("SIGINT", onInstallSignal);
  process.on("SIGTERM", onInstallSignal);

  // Replace no package file while the old Host can still be running from it.
  const lockDeadline = Date.now() + envMs("SF_UPDATE_LOCK_WAIT_MS", 120_000);
  while (hostLockBlocks()) {
    if (Date.now() >= lockDeadline) {
      failUpdate("update_install_failed");
      return;
    }
    await sleep(pollMs);
  }
  if (deferredSignal) {
    stopWithoutRestart(deferredSignal);
    return;
  }

  transition("installing");
  let install;
  try {
    install = await runInstall();
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    failUpdate("update_install_failed");
    return;
  }
  process.off("SIGINT", onInstallSignal);
  process.off("SIGTERM", onInstallSignal);
  if (install.timedOut || install.code !== 0) {
    failUpdate("update_install_failed");
    return;
  }
  if (deferredSignal) {
    stopWithoutRestart(deferredSignal);
    return;
  }

  transition("verifying");
  const entry = installedEntry(journal.globalPrefix);
  const version = await runCapture([entry, "--version"], 30_000);
  if (version.code !== 0 || version.stdout.trim() !== journal.toVersion) {
    log(`verify version ${JSON.stringify(version.stdout.trim())}`);
    failUpdate("update_verify_failed");
    return;
  }
  const sanity = await runCapture([entry, "internal", "native-check"], 30_000);
  if (sanity.code !== 0) {
    log("verify native-check failed");
    failUpdate("update_verify_failed");
    return;
  }

  transition("restarting");
  const argv = journal.launch.argv;
  if (argv.length === 0 || typeof argv[0] !== "string" || typeof journal.launch.cwd !== "string") {
    failUpdate("update_start_failed");
    return;
  }
  const mode = journal.launch.mode === "attached" ? "attached" : "detached";
  const logFd = mode === "detached" ? fs.openSync(logPath, "a", 0o600) : null;
  hostChild = spawn(argv[0], argv.slice(1), {
    cwd: journal.launch.cwd,
    env: childEnv(),
    stdio: mode === "attached" ? "inherit" : ["ignore", logFd, logFd],
    detached: mode === "detached",
    windowsHide: true,
  });
  if (logFd !== null) fs.closeSync(logFd);
  if (mode === "detached") hostChild.unref();
  hostChild.once("exit", (code, signal) => {
    hostExit = { code, signal };
  });
  hostChild.once("error", () => {
    hostExit = { code: 1, signal: null };
  });
  if (mode === "attached") {
    const forward = (signal) => {
      if (hostChild?.pid === undefined) return;
      try { hostChild.kill(signal); } catch { /* already gone */ }
    };
    process.on("SIGINT", () => forward("SIGINT"));
    process.on("SIGTERM", () => forward("SIGTERM"));
  }

  transition("health_check");
  if (typeof journal.launch.hostUrl !== "string" || journal.launch.hostUrl === "") {
    failUpdate("update_start_failed");
    return;
  }
  const base = envMs("SF_UPDATE_HEALTH_BASE_MS", 120_000);
  const cap = envMs("SF_UPDATE_HEALTH_CAP_MS", 30 * 60 * 1000);
  const started = Date.now();
  const hard = started + cap;
  let deadline = Math.min(started + base, hard);
  let lastProgress = "";
  let healthy = false;
  while (Date.now() < deadline && Date.now() < hard) {
    if (hostExit) {
      log(`host exited during health check (${hostExit.code ?? hostExit.signal})`);
      failUpdate("update_start_failed");
      return;
    }
    const ready = await probe("/readyz");
    const live = await probe("/livez");
    if (
      ready?.status === 200 &&
      ready.body?.ready === true &&
      live?.status === 200 &&
      live.body?.version === journal.toVersion
    ) {
      healthy = true;
      break;
    }
    const progress = readProgressAt();
    if (progress !== "" && progress !== lastProgress && hostExit === null && pidAlive(hostChild.pid)) {
      lastProgress = progress;
      deadline = Math.min(Date.now() + base, hard);
    }
    await sleep(pollMs);
  }
  if (!healthy) {
    failUpdate("update_health_timeout");
    return;
  }

  journal.outcome = { status: "succeeded", code: null, step: "succeeded" };
  transition("succeeded");
  releaseLock();
  if (mode === "attached") {
    const code = await waitExit(hostChild);
    process.exit(code);
  }
  process.exit(0);
}

main().catch((err) => {
  try {
    log(err instanceof Error ? err.message : String(err));
  } catch {
    // ignore
  }
  failUpdate("update_install_failed");
});
