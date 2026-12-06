import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const updateDir = path.dirname(fileURLToPath(import.meta.url));
const homeDir = path.dirname(path.dirname(updateDir));
const logPath = path.join(updateDir, "update.log");
const progressPath = path.join(updateDir, "progress.json");
const pollMs = envMs("SF_UPDATE_POLL_MS", 200);
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH|CREDENTIAL|PRIVATE)/i;

let journal = null;
let finishing = false;
let npmChild = null;
let hostChild = null;
let hostExit = null;
let hostGeneration = 0;

function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function secretValues() {
  const values = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string" || value.length < 8) continue;
    if (!SECRET_NAME.test(key)) continue;
    values.push(value);
  }
  values.sort((a, b) => b.length - a.length);
  return values;
}

function scrub(text) {
  let out = String(text);
  for (const value of secretValues()) {
    if (value !== "" && out.includes(value)) out = out.split(value).join("[REDACTED]");
  }
  out = out.replace(/(_authToken=)\S+/g, "$1[REDACTED]");
  out = out.replace(/(_auth=)\S+/g, "$1[REDACTED]");
  out = out.replace(/(\/\/\S+\/:_password=)\S+/g, "$1[REDACTED]");
  out = out.replace(/Authorization:\s*(?:Bearer\s+)?\S+/gi, "Authorization: [REDACTED]");
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1$2:[REDACTED]@");
  return out;
}

function log(line) {
  const text = scrub(line.endsWith("\n") ? line : `${line}\n`);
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
    ...(journal.restart === false ? { restart: false } : {}),
    ...(journal.action === "rollback" ? { action: "rollback" } : {}),
    backupPath: journal.backupPath ?? null,
    globalPrefix: journal.globalPrefix ?? null,
    updaterPid: journal.updaterPid ?? null,
    startedAt: journal.startedAt,
    updatedAt: new Date().toISOString(),
    outcome: journal.outcome
      ? {
          status: journal.outcome.status,
          code: journal.outcome.code,
          step: journal.outcome.step,
          ...(journal.outcome.failedAt ? { failedAt: journal.outcome.failedAt } : {}),
        }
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

function pruneUpdates() {
  try {
    const root = path.join(homeDir, "updates");
    if (!fs.existsSync(root)) return;
    const dirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const full = path.join(root, entry.name);
        let stamp = 0;
        let rollbackSource = false;
        try {
          stamp = fs.statSync(full).mtimeMs;
        } catch {
          stamp = 0;
        }
        try {
          const body = JSON.parse(fs.readFileSync(path.join(full, "journal.json"), "utf8"));
          const started = Date.parse(body.startedAt);
          if (Number.isFinite(started)) stamp = started;
          rollbackSource = body.outcome?.status === "succeeded" && body.action !== "rollback";
        } catch {
          // a directory without a readable journal sorts by mtime
        }
        return { name: entry.name, full, stamp, rollbackSource };
      })
      .sort((a, b) => b.stamp - a.stamp);
    // Keep the backups sf update --rollback can use apart from failed or cancelled attempts.
    const keep = new Set([
      ...dirs.filter((entry) => entry.rollbackSource).slice(0, 3).map((entry) => entry.name),
      ...dirs.filter((entry) => !entry.rollbackSource).slice(0, 3).map((entry) => entry.name),
    ]);
    keep.add(journal.updateId);
    for (const entry of dirs) {
      if (keep.has(entry.name)) continue;
      fs.rmSync(entry.full, { recursive: true, force: true });
    }
  } catch {
    // pruning must not change the outcome already written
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

function manualCommands() {
  const version = typeof journal?.fromVersion === "string" ? journal.fromVersion : "";
  const backup = typeof journal?.backupPath === "string" ? journal.backupPath.trim() : "";
  const restore = backup !== "" ? `sf restore ${backup}` : "sf restore <backup>";
  return `npm install -g stageflow@${version}\n${restore}`;
}

function recordFailed(code) {
  if (finishing) return;
  finishing = true;
  try { stopNpm(); } catch { /* still record the failure */ }
  try { stopLaunchedHost(); } catch { /* still record the failure */ }
  try {
    if (journal) {
      const failedStep = journal.step;
      journal.outcome = { status: "failed", code, step: failedStep };
      transition("failed");
      pruneUpdates();
      releaseLock();
    }
  } catch {
    // the process still has to end
  }
  log(`failed ${code}`);
  process.exit(1);
}

async function failManual(origin, rollbackStep, err) {
  try { stopNpm(); } catch { /* still record the failure */ }
  try { await stopRunningHost(); } catch { /* still record the failure */ }
  const reason = err instanceof Error ? err.message : String(err);
  log(`rollback failed at ${rollbackStep}: ${reason}`);
  log("manual recovery:");
  log(manualCommands());
  try {
    if (journal) {
      journal.outcome = {
        status: "failed_manual",
        code: "update_rollback_failed",
        step: origin.step,
        failedAt: { code: origin.code, step: origin.step, rollbackStep },
      };
      transition("failed_manual");
      pruneUpdates();
      releaseLock();
    }
  } catch {
    // the process still has to end
  }
  process.exit(1);
}

async function rollback(code, failedStep) {
  if (finishing) return;
  finishing = true;
  const origin = { code, step: failedStep };
  let rollbackStep = "stop";
  try {
    try { stopNpm(); } catch { /* the rollback still has to run */ }
    transition("rolling_back");
    log("rollback stop");
    await stopRunningHost();
    rollbackStep = "reinstall";
    log("rollback reinstall");
    await reinstallPrevious();
    rollbackStep = "verify";
    log("rollback verify");
    await verifyInstalled(journal.fromVersion);
    rollbackStep = "restore";
    log("rollback restore");
    await restoreBackup();
    if (journal.restart === false) {
      journal.outcome = { status: "rolled_back", code, step: failedStep };
      transition("rolled_back");
      pruneUpdates();
      releaseLock();
      process.exit(1);
    }
    rollbackStep = "relaunch";
    log("rollback relaunch");
    launchHost();
    rollbackStep = "health";
    log("rollback health");
    const health = await pollHealth(journal.fromVersion);
    if (health !== "ok") throw new Error(health);
    journal.outcome = { status: "rolled_back", code, step: failedStep };
    transition("rolled_back");
    pruneUpdates();
    releaseLock();
  } catch (err) {
    await failManual(origin, rollbackStep, err);
    return;
  }
  if (journal.launch.mode === "attached" && hostChild) {
    // The old Host now owns this terminal; stay its parent until it exits.
    await waitExit(hostChild);
  }
  process.exit(1);
}

async function rollbackOnly() {
  if (finishing) return;
  finishing = true;
  const origin = { code: "update_rollback_failed", step: "rolling_back" };
  let rollbackStep = "reinstall";
  try {
    transition("rolling_back");
    log("rollback reinstall");
    await reinstallPrevious();
    rollbackStep = "verify";
    log("rollback verify");
    await verifyInstalled(journal.fromVersion);
    rollbackStep = "restore";
    log("rollback restore");
    await restoreBackup();
    if (journal.restart !== false) {
      rollbackStep = "relaunch";
      log("rollback relaunch");
      launchHost();
      rollbackStep = "health";
      log("rollback health");
      const health = await pollHealth(journal.fromVersion);
      if (health !== "ok") throw new Error(health);
    }
    journal.outcome = { status: "rolled_back", code: null, step: "rolled_back" };
    transition("rolled_back");
    pruneUpdates();
    releaseLock();
  } catch (err) {
    await failManual(origin, rollbackStep, err);
    return;
  }
  if (journal.restart !== false && journal.launch.mode === "attached" && hostChild) {
    await waitExit(hostChild);
  }
  process.exit(0);
}

async function failUpdate(code) {
  if (finishing) return;
  const step = journal?.step;
  if (step === "installing" || step === "verifying" || step === "restarting" || step === "health_check") {
    await rollback(code, step);
    return;
  }
  recordFailed(code);
}

function stopWithoutRestart(signal) {
  if (finishing) return;
  finishing = true;
  log(`received ${signal} during install; stopping without restart`);
  try {
    const failedStep = journal.step;
    journal.outcome = { status: "failed", code: "update_interrupted", step: failedStep };
    transition("failed");
    pruneUpdates();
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

function runCapture(args, timeoutMs, envExtra) {
  return new Promise((resolve) => {
    const env = childEnv();
    if (envExtra) {
      for (const [key, value] of Object.entries(envExtra)) {
        if (typeof value === "string") env[key] = value;
      }
    }
    const child = spawn(process.execPath, args, {
      env,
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

function runInstall(spec, preferOffline) {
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
    spec,
    "--no-audit",
    "--no-fund",
  ];
  if (preferOffline) args.push("--prefer-offline");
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

async function reinstallPrevious() {
  const spec = `stageflow@${journal.fromVersion}`;
  const offline = await runInstall(spec, true);
  if (!offline.timedOut && offline.code === 0) return;
  log("rollback install offline failed; trying online");
  const online = await runInstall(spec, false);
  if (online.timedOut || online.code !== 0) {
    throw new Error(`reinstall exited ${online.code}`);
  }
}

async function verifyInstalled(version) {
  const entry = installedEntry(journal.globalPrefix);
  const shown = await runCapture([entry, "--version"], 30_000);
  if (shown.code !== 0 || shown.stdout.trim() !== version) {
    log(`verify version ${JSON.stringify(shown.stdout.trim())}`);
    throw new Error("verify version");
  }
  const sanity = await runCapture([entry, "internal", "native-check"], 30_000);
  if (sanity.code !== 0) {
    log("verify native-check failed");
    throw new Error("verify native");
  }
}

async function restoreBackup() {
  const backup = typeof journal.backupPath === "string" ? journal.backupPath.trim() : "";
  if (backup === "") throw new Error("missing backup");
  const entry = installedEntry(journal.globalPrefix);
  const result = await runCapture(
    [entry, "restore", backup, "--force", "--json"],
    envMs("SF_UPDATE_RESTORE_TIMEOUT_MS", 60_000),
    { STAGEFLOW_HOME: homeDir },
  );
  if (result.code !== 0) {
    if (result.stdout.trim() !== "") log(result.stdout.trimEnd());
    if (result.stderr.trim() !== "") log(result.stderr.trimEnd());
    throw new Error(`restore exited ${result.code}`);
  }
  const trimmed = result.stdout.trim();
  if (trimmed.startsWith("{")) {
    let body = null;
    try {
      body = JSON.parse(trimmed);
    } catch {
      throw new Error("restore json");
    }
    if (body && body.ok === false) throw new Error("restore not ok");
  }
  log("rollback restore ok");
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

async function stopRunningHost() {
  const child = hostChild;
  if (child?.pid !== undefined && child.exitCode === null && !hostExit && pidAlive(child.pid)) {
    killPid(child.pid, "SIGTERM");
    const bound = envMs("SF_UPDATE_STOP_WAIT_MS", 10_000);
    const deadline = Date.now() + bound;
    while (Date.now() < deadline) {
      if (hostExit || child.exitCode !== null || !pidAlive(child.pid)) break;
      await sleep(pollMs);
    }
    if (child.exitCode === null && !hostExit && pidAlive(child.pid)) {
      log("host did not exit after SIGTERM; sending SIGKILL");
      killPid(child.pid, "SIGKILL");
      const killDeadline = Date.now() + bound;
      while (Date.now() < killDeadline && pidAlive(child.pid)) await sleep(pollMs);
    }
  }
  const lockDeadline = Date.now() + envMs("SF_UPDATE_LOCK_WAIT_MS", 120_000);
  while (hostLockBlocks()) {
    if (Date.now() >= lockDeadline) throw new Error("host.lock still held");
    await sleep(pollMs);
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

function readProgress() {
  try {
    const body = JSON.parse(fs.readFileSync(progressPath, "utf8"));
    return { at: typeof body.at === "string" ? body.at : "", done: body.done === true };
  } catch {
    return { at: "", done: false };
  }
}

function probe(pathname) {
  const hostUrl = journal.launch.hostUrl;
  if (typeof hostUrl !== "string" || hostUrl === "") return Promise.resolve(null);
  let url;
  try {
    url = new URL(pathname, hostUrl);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const req = http.get(url, { headers: { connection: "close" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = null;
        }
        finish({ status: res.statusCode, body });
      });
      res.on("error", () => finish(null));
    });
    timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, 1000);
    req.on("error", () => finish(null));
  });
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

function launchHost() {
  try { fs.rmSync(progressPath, { force: true }); } catch { /* a stale record only extends the wait */ }
  const argv = journal.launch.argv;
  if (argv.length === 0 || typeof argv[0] !== "string" || typeof journal.launch.cwd !== "string") {
    throw new Error("missing launch");
  }
  const mode = journal.launch.mode === "attached" ? "attached" : "detached";
  const logFd = mode === "detached" ? fs.openSync(logPath, "a", 0o600) : null;
  hostGeneration += 1;
  const generation = hostGeneration;
  hostExit = null;
  try {
    hostChild = spawn(argv[0], argv.slice(1), {
      cwd: journal.launch.cwd,
      env: childEnv(),
      stdio: mode === "attached" ? "inherit" : ["ignore", logFd, logFd],
      detached: mode === "detached",
      windowsHide: true,
    });
  } finally {
    if (logFd !== null) fs.closeSync(logFd);
  }
  const noteExit = (code, signal) => {
    if (generation !== hostGeneration) return;
    hostExit = { code, signal };
  };
  if (hostChild.exitCode !== null) noteExit(hostChild.exitCode, null);
  if (mode === "detached") hostChild.unref();
  hostChild.once("exit", (code, signal) => noteExit(code, signal));
  hostChild.once("error", () => noteExit(1, null));
  if (mode === "attached") {
    const forward = (signal) => {
      if (hostChild?.pid === undefined) return;
      try { hostChild.kill(signal); } catch { /* already gone */ }
    };
    process.on("SIGINT", () => forward("SIGINT"));
    process.on("SIGTERM", () => forward("SIGTERM"));
  }
  return mode;
}

async function pollHealth(expectedVersion) {
  if (typeof journal.launch.hostUrl !== "string" || journal.launch.hostUrl === "") return "no-url";
  const base = envMs("SF_UPDATE_HEALTH_BASE_MS", 120_000);
  const cap = envMs("SF_UPDATE_HEALTH_CAP_MS", 30 * 60 * 1000);
  const started = Date.now();
  const hard = started + cap;
  let deadline = Math.min(started + base, hard);
  let lastProgress = "";
  while (Date.now() < deadline && Date.now() < hard) {
    if (hostExit) return "exited";
    const ready = await probe("/readyz");
    const live = await probe("/livez");
    if (
      ready?.status === 200 &&
      ready.body?.ready === true &&
      live?.status === 200 &&
      live.body?.version === expectedVersion
    ) {
      return "ok";
    }
    // A host that exits as soon as it has served /readyz can reset /livez.
    // That exit is the healthy handoff, not a failed start. Codes 0 and 1
    // stay failures: a signalled stop and the crash/rollback exits use them.
    if (
      hostExit?.signal == null &&
      (hostExit?.code ?? 0) > 1 &&
      ready?.status === 200 &&
      ready.body?.ready === true
    ) {
      return "ok";
    }
    const progress = readProgress();
    const alive = hostExit === null && hostChild && pidAlive(hostChild.pid);
    // A single migration can outlast the base deadline; keep waiting while one is running, up to the cap.
    if (alive && progress.at !== "" && (progress.at !== lastProgress || !progress.done)) {
      lastProgress = progress.at;
      deadline = Math.min(Date.now() + base, hard);
    }
    await sleep(pollMs);
  }
  return "timeout";
}

async function main() {
  const file = path.join(updateDir, "journal.json");
  journal = JSON.parse(fs.readFileSync(file, "utf8"));
  journal.updaterPid = process.pid;
  if (!journal.launch || !Array.isArray(journal.launch.argv)) {
    await failUpdate("update_start_failed");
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
      await failUpdate("update_install_failed");
      return;
    }
    await sleep(pollMs);
  }
  if (deferredSignal) {
    stopWithoutRestart(deferredSignal);
    return;
  }

  if (journal.action === "rollback") {
    process.off("SIGINT", onInstallSignal);
    process.off("SIGTERM", onInstallSignal);
    await rollbackOnly();
    return;
  }

  transition("installing");
  let install;
  try {
    install = await runInstall(`stageflow@${journal.toVersion}`, false);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    await failUpdate("update_install_failed");
    return;
  }
  process.off("SIGINT", onInstallSignal);
  process.off("SIGTERM", onInstallSignal);
  if (install.timedOut || install.code !== 0) {
    // A completed install plus an operator signal stops without restart.
    // A non-zero or killed install can leave a broken package, so roll back.
    if (deferredSignal) log(`received ${deferredSignal} and the install did not finish; rolling back`);
    await failUpdate("update_install_failed");
    return;
  }
  if (deferredSignal) {
    stopWithoutRestart(deferredSignal);
    return;
  }

  transition("verifying");
  try {
    await verifyInstalled(journal.toVersion);
  } catch {
    await failUpdate("update_verify_failed");
    return;
  }

  if (journal.restart === false) {
    journal.outcome = { status: "succeeded", code: null, step: "succeeded" };
    transition("succeeded");
    pruneUpdates();
    releaseLock();
    process.exit(0);
  }

  transition("restarting");
  let mode;
  try {
    mode = launchHost();
  } catch {
    await failUpdate("update_start_failed");
    return;
  }

  transition("health_check");
  const health = await pollHealth(journal.toVersion);
  if (health === "exited") {
    log(`host exited during health check (${hostExit?.code ?? hostExit?.signal})`);
    await failUpdate("update_start_failed");
    return;
  }
  if (health !== "ok") {
    await failUpdate(health === "no-url" ? "update_start_failed" : "update_health_timeout");
    return;
  }

  journal.outcome = { status: "succeeded", code: null, step: "succeeded" };
  transition("succeeded");
  pruneUpdates();
  releaseLock();
  if (mode === "attached") {
    const code = await waitExit(hostChild);
    process.exit(code);
  }
  process.exit(0);
}

main().catch(async (err) => {
  try {
    log(err instanceof Error ? err.message : String(err));
  } catch {
    // ignore
  }
  if (finishing) process.exit(1);
  await failUpdate("update_install_failed");
});
