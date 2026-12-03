import { installPathsFor, otherInstallProcesses, readPosixProcessList, type ProcessListReadResult } from "../update/processList.js";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import path from "node:path";
import { globalStageflowHome } from "../project/globalHome.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { readStageflowHomeId } from "../diagnostics/checks.js";
import { BackupError, createBackup } from "../runstore/backup.js";
import { createRunStore } from "../runstore/createStore.js";
import {
  clientAuthorizationHeaders,
  resolveClientBearerToken,
} from "../server/controlToken.js";
import {
  hostBaseUrl,
  probeStageflowHost,
  type ServiceProbeResult,
} from "../server/ensureGlobalService.js";
import {
  listUpdateJournals,
  newUpdateId,
  readUpdateJournal,
  releaseUpdateLock,
  tryAcquireUpdateLock,
  updateDir,
  updateLockExists,
  writeUpdateJournal,
  type UpdateJournal,
  type UpdateLastOutcome,
} from "../update/journal.js";
import type { UpdateLaunchSpec } from "../update/launchSpec.js";
import { runUpdaterScript } from "../update/productionExecutor.js";
import type { UpdatePreflightResult } from "../update/preflightTypes.js";
import type { UpdateStatus } from "../update/statusTypes.js";
import { isInProgressUpdateJournal } from "../update/journalTerminal.js";
import { probeInstallEnvironmentFromProcess } from "../update/liveInstallProbe.js";
import type { InstallDescriptor } from "../update/types.js";
import { updateCheckExitCode, UpdateService } from "../update/updateService.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";

export const UPDATE_EXIT_NOT_AUTO = 12;
export const UPDATE_EXIT_ROLLED_BACK = 13;
export const UPDATE_EXIT_FAILED_MANUAL = 14;
export const UPDATE_EXIT_CANCELLED = 15;
export const UPDATE_EXIT_FAILED = 16;


function updateCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export const UPDATE_USAGE = `Usage:
  sf update --check [--json]
  sf update [--yes] [--json]
  sf update --rollback [--yes] [--json]

Check or apply a Stageflow update.

--check exits 0 when up to date, 10 when an update is available, 11 when checks are disabled, 1 on a check error.

Apply uses the Host preflight and apply routes when a Host is running for this data directory, then prints each step until the outcome is terminal. With the Host down and an install that can update itself, it backs up, installs and verifies without restarting the Host. Any other install prints the command and exits 12.

--rollback reinstalls the version from before the most recent update backup and restores that backup. The Host must be down. Runs and changes since that update are lost.

--yes skips confirmation. Without --yes, a non-interactive stdin refuses instead of waiting.

Apply exits 0 on success, 13 when it rolls back, 14 when rollback needs manual recovery, 15 when it is cancelled, 16 when it fails, 12 when the install is not automatic, 11 when checks are disabled, and 1 on a refusal or error. Rollback exits 0 on success, 14 on failed_manual, 16 on failure, 12 when the install is not automatic, and 1 on a refusal.`;

type ParsedUpdateArgs = {
  help: boolean;
  json: boolean;
  check: boolean;
  yes: boolean;
  rollback: boolean;
};

export type UpdateCommandOptions = {
  error?: (line: string) => void;
  fetch?: typeof fetch;
  probeHost?: () => Promise<ServiceProbeResult>;
  hostBaseUrl?: string;
  probeInstall?: () => InstallDescriptor;
  registryFetch?: typeof fetch;
  telemetryCi?: string;
  currentVersion?: string;
  stdinIsTTY?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  pollMs?: number;
  followMs?: number;
  now?: () => Date;
  readProcessList?: () => ProcessListReadResult;
};

function refuseOtherInstallProcesses(
  descriptor: InstallDescriptor,
  out: Report,
  options: UpdateCommandOptions,
): number | null {
  const listed = (options.readProcessList ?? readPosixProcessList)();
  if (!listed.ok) return null;
  const others = otherInstallProcesses({
    installPaths: installPathsFor(descriptor),
    hostPid: process.pid,
    processes: listed.processes,
  });
  if (others.length === 0) return null;
  return report(
    out,
    1,
    { ok: false, code: "update_other_processes", processes: others },
    [
      "Other Stageflow processes are running from this install. Stop them, then run sf update again:",
      ...others.map((p) => `  pid ${p.pid}: ${p.command}`),
    ],
  );
}

const TERMINAL_OUTCOMES = new Set([
  "succeeded",
  "rolled_back",
  "failed_manual",
  "cancelled",
  "failed",
  "interrupted",
]);

function parseUpdateArgs(args: string[]): ParsedUpdateArgs {
  if (args.length === 0) {
    return { help: false, json: false, check: false, yes: false, rollback: false };
  }
  if (args[0] === "--help" || args[0] === "-h") {
    return { help: true, json: false, check: false, yes: false, rollback: false };
  }
  let json = false;
  let check = false;
  let yes = false;
  let rollback = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "--check") check = true;
    else if (arg === "--yes") yes = true;
    else if (arg === "--rollback") rollback = true;
    else if (arg === "--help" || arg === "-h") return { help: true, json, check, yes, rollback };
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (check && rollback) throw new Error("--check cannot be combined with --rollback");
  return { help: false, json, check, yes, rollback };
}

function formatStatusLines(status: UpdateStatus): string[] {
  const lines = [
    `current: ${status.current}`,
    `latest: ${status.latest ?? "unknown"}`,
    `available: ${status.available ? "yes" : "no"}`,
    `install_method: ${status.installMethod}`,
    `checks_enabled: ${status.checksEnabled ? "yes" : "no"}`,
  ];
  if (status.checksDisabledReason) {
    lines.push(`checks_disabled_reason: ${status.checksDisabledReason}`);
  }
  if (status.lastCheckError) {
    lines.push(`last_check_error: ${status.lastCheckError}`);
  }
  if (status.kind) lines.push(`kind: ${status.kind}`);
  return lines;
}

function hostIsThisDirectory(probe: ServiceProbeResult): boolean {
  return probe === "up" || probe === "starting";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function promptYes(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === "y" || normalized === "yes");
    });
  });
}

async function confirmed(
  question: string,
  parsed: ParsedUpdateArgs,
  options: UpdateCommandOptions,
): Promise<"yes" | "no" | "notty"> {
  if (parsed.yes) return "yes";
  const tty = options.stdinIsTTY ?? process.stdin.isTTY === true;
  if (!tty) return "notty";
  const confirm = options.confirm;
  if (confirm) return (await updateCall(() => confirm(question))) ? "yes" : "no";
  return (await updateCall(() => promptYes(question))) ? "yes" : "no";
}

function applyExitCode(outcome: string): number {
  switch (outcome) {
    case "succeeded":
      return 0;
    case "rolled_back":
      return UPDATE_EXIT_ROLLED_BACK;
    case "failed_manual":
      return UPDATE_EXIT_FAILED_MANUAL;
    case "cancelled":
      return UPDATE_EXIT_CANCELLED;
    case "failed":
    case "interrupted":
      return UPDATE_EXIT_FAILED;
    default:
      return 1;
  }
}

function rollbackExitCode(outcome: string): number {
  if (outcome === "rolled_back") return 0;
  if (outcome === "failed_manual") return UPDATE_EXIT_FAILED_MANUAL;
  return UPDATE_EXIT_FAILED;
}

type Report = {
  json: boolean;
  log: (line: string) => void;
  error: (line: string) => void;
};

function report(out: Report, code: number, payload: Record<string, unknown>, lines: string[]): number {
  if (out.json) {
    for (const line of lines) out.error(line);
    out.log(JSON.stringify({ ...payload, exitCode: code }));
  } else if (code === 0) {
    for (const line of lines) out.log(line);
  } else {
    for (const line of lines) out.error(line);
  }
  return code;
}

function capabilityReason(status: UpdateStatus): string {
  return status.capability.kind === "auto" ? "" : status.capability.reason;
}

function notAutoLines(status: UpdateStatus): string[] {
  const reason = capabilityReason(status);
  const lines = [
    `This install cannot be updated in place (${status.installMethod}${reason ? `, ${reason}` : ""}).`,
  ];
  if (status.capability.kind === "command") {
    for (const command of status.capability.commands) lines.push(command.text);
  } else {
    lines.push("No update command is available for this install.");
  }
  return lines;
}

function notAutoPayload(status: UpdateStatus): Record<string, unknown> {
  return {
    ok: false,
    code: "update_not_allowed",
    installMethod: status.installMethod,
    reason: capabilityReason(status) || null,
    commands: status.capability.kind === "command" ? status.capability.commands : [],
  };
}

async function fetchStatusFromHost(
  baseUrl: string,
  fetchImpl: typeof fetch,
): Promise<UpdateStatus> {
  const token = resolveClientBearerToken("POST");
  if (token === undefined) {
    throw new Error("Host is running but no control token is available for sf update");
  }
  const res = await updateCall(() => fetchImpl(`${baseUrl}/api/update/check`, {
    method: "POST",
    headers: {
      ...clientAuthorizationHeaders("POST"),
      "Content-Type": "application/json",
    },
  }));
  const body = (await updateCall(() => res.json())) as UpdateStatus & { status?: UpdateStatus; code?: string };
  if (res.status === 429 && body.status) return body.status;
  if (!res.ok) {
    throw new Error(`Host update check failed (${res.status})`);
  }
  return body as UpdateStatus;
}

async function hostRequest(
  baseUrl: string,
  fetchImpl: typeof fetch,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const token = resolveClientBearerToken(method);
  if (token === undefined) {
    throw new Error("Host is running but no control token is available for sf update");
  }
  const res = await updateCall(() => fetchImpl(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...clientAuthorizationHeaders(method),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  let parsed: unknown = null;
  try {
    parsed = await updateCall(() => res.json());
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

function preflightLines(body: UpdatePreflightResult): string[] {
  const lines: string[] = [];
  if (body.blockers.length === 0) lines.push("preflight: ok");
  else {
    lines.push("preflight blockers:");
    for (const item of body.blockers) lines.push(`  ${item.code}`);
  }
  if (body.warnings.length > 0) {
    lines.push("warnings:");
    for (const item of body.warnings) lines.push(`  ${item.code}`);
  }
  if (body.backup) {
    lines.push(
      `backup: estimated ${body.backup.estimatedBytes} bytes, free ${body.backup.freeBytes} bytes`,
    );
  }
  return lines;
}

function outcomePayload(
  outcome: UpdateLastOutcome,
  fallback: { fromVersion: string; toVersion: string; installMethod: string },
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: outcome.status === "succeeded",
    outcome: outcome.status,
    code: outcome.code,
    step: outcome.step,
    updateId: outcome.updateId,
    fromVersion: outcome.fromVersion ?? fallback.fromVersion,
    toVersion: outcome.toVersion ?? fallback.toVersion,
    backupPath: outcome.backupPath ?? null,
    installMethod: fallback.installMethod,
    ...(outcome.recoveryInstructions ? { recoveryInstructions: outcome.recoveryInstructions } : {}),
    ...extra,
  };
}

async function followHostApply(
  baseUrl: string,
  fetchImpl: typeof fetch,
  out: Report,
  options: UpdateCommandOptions,
  targetVersion: string,
): Promise<UpdateLastOutcome> {
  const pollMs = options.pollMs ?? (Number(process.env.SF_UPDATE_POLL_MS) || 250);
  const followMs = options.followMs ?? (Number(process.env.SF_UPDATE_CLI_FOLLOW_MS) || 35 * 60 * 1000);
  const deadline = Date.now() + followMs;
  let lastStep = "";
  let announcedRestart = false;
  const say = (line: string) => {
    if (out.json) out.error(line);
    else out.log(line);
  };
  while (Date.now() < deadline) {
    let status = await updateCall(() => readUpdateStatus(baseUrl, fetchImpl));
    if (status === "down") {
      if (!announcedRestart) {
        say("Host is restarting; waiting for /livez");
        announcedRestart = true;
      }
      const live = await updateCall(() => readLivez(baseUrl, fetchImpl));
      if (live) {
        say(`Host answered /livez${live.version ? ` (${live.version})` : ""}`);
        status = await updateCall(() => readUpdateStatus(baseUrl, fetchImpl));
      }
    }
    if (status !== "down") {
      if (status.apply && status.apply.step !== lastStep) {
        lastStep = status.apply.step;
        say(`step ${status.apply.step}`);
      }
      const last = status.lastOutcome;
      if (last && TERMINAL_OUTCOMES.has(last.status)) {
        if (last.step !== lastStep) say(`step ${last.status}`);
        return last;
      }
    }
    await updateCall(() => sleep(pollMs));
  }
  throw new Error(
    `Timed out waiting for the update to finish (target ${targetVersion})`,
  );
}

async function readUpdateStatus(
  baseUrl: string,
  fetchImpl: typeof fetch,
): Promise<UpdateStatus | "down"> {
  try {
    const res = await updateCall(() => hostRequest(baseUrl, fetchImpl, "GET", "/api/update"));
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Host update status failed (${res.status})`);
    }
    if (!okBody(res)) return "down";
    return res.body as UpdateStatus;
  } catch {
    return "down";
  }
}

function okBody(res: { status: number }): boolean {
  return res.status >= 200 && res.status < 300;
}

async function readLivez(
  baseUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ version?: string } | null> {
  try {
    const res = await updateCall(() => fetchImpl(`${baseUrl}/livez`));
    if (!res.ok) return null;
    const body = (await updateCall(() => res.json())) as { version?: unknown; service?: unknown };
    if (body?.service !== "stageflow") return null;
    return { ...(typeof body.version === "string" ? { version: body.version } : {}) };
  } catch {
    return null;
  }
}

function directLaunch(): UpdateLaunchSpec {
  return {
    argv: [],
    cwd: process.cwd(),
    mode: "attached",
  };
}

function streamLines(onLine: (line: string) => void): { push: (chunk: string) => void; flush: () => void } {
  let pending = "";
  return {
    push(chunk: string) {
      pending += chunk;
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";
      for (const line of parts) {
        const trimmed = line.trimEnd();
        if (trimmed !== "") onLine(trimmed);
      }
    },
    flush() {
      const trimmed = pending.trimEnd();
      pending = "";
      if (trimmed !== "") onLine(trimmed);
    },
  };
}

async function runCopiedUpdater(
  home: string,
  journal: UpdateJournal,
  out: Report,
): Promise<UpdateJournal | null> {
  const directory = updateDir(home, journal.updateId);
  const lines = streamLines((line) => {
    if (out.json) out.error(line);
    else out.log(line);
  });
  await updateCall(() => runUpdaterScript(directory, { onOutput: lines.push }));
  lines.flush();
  return readUpdateJournal(home, journal.updateId);
}

export async function runUpdateCommand(
  args: string[],
  log: (line: string) => void = console.log,
  options: UpdateCommandOptions = {},
): Promise<number> {
  const parsed = parseUpdateArgs(args);
  if (parsed.help) {
    log(UPDATE_USAGE);
    return 0;
  }

  const out: Report = {
    json: parsed.json,
    log,
    error: options.error ?? ((line) => console.error(line)),
  };

  if (parsed.check) return runCheck(parsed, out, options);
  if (parsed.rollback) return runRollback(parsed, out, options);
  return runApply(parsed, out, options);
}

async function probeHost(options: UpdateCommandOptions, baseUrl: string): Promise<ServiceProbeResult> {
  if (options.probeHost) return options.probeHost();
  return probeStageflowHost(baseUrl, {
    expectedHomeId: () => readStageflowHomeId(),
  });
}

async function runCheck(
  parsed: ParsedUpdateArgs,
  out: Report,
  options: UpdateCommandOptions,
): Promise<number> {
  const base = options.hostBaseUrl ?? hostBaseUrl();
  const probe = await updateCall(() => probeHost(options, base));
  const fetchImpl = options.fetch ?? fetch;
  const status = hostIsThisDirectory(probe)
    ? await updateCall(() => fetchStatusFromHost(base, fetchImpl))
    : (await updateCall(() => directService(options).checkNow())).status;

  if (parsed.json) out.log(JSON.stringify(status));
  else for (const line of formatStatusLines(status)) out.log(line);
  return updateCheckExitCode(status);
}

function directService(options: UpdateCommandOptions): UpdateService {
  const probe = options.probeInstall ?? (() => probeInstallEnvironmentFromProcess());
  return new UpdateService({
    homeDir: globalStageflowHome(),
    skipSchedule: true,
    probe,
    ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
    ...(options.registryFetch ? { fetch: options.registryFetch } : {}),
    ...(options.telemetryCi !== undefined ? { telemetryCi: options.telemetryCi } : {}),
  });
}

async function loadDirectStatus(options: UpdateCommandOptions): Promise<UpdateStatus> {
  const service = directService(options);
  try {
    return (await updateCall(() => service.checkNow())).status;
  } finally {
    service.dispose();
  }
}

async function runApply(
  parsed: ParsedUpdateArgs,
  out: Report,
  options: UpdateCommandOptions,
): Promise<number> {
  const base = options.hostBaseUrl ?? hostBaseUrl();
  const probe = await updateCall(() => probeHost(options, base));
  const fetchImpl = options.fetch ?? fetch;
  if (hostIsThisDirectory(probe)) {
    return applyThroughHost(parsed, out, options, base, fetchImpl);
  }
  return applyDirect(parsed, out, options);
}

async function applyThroughHost(
  parsed: ParsedUpdateArgs,
  out: Report,
  options: UpdateCommandOptions,
  base: string,
  fetchImpl: typeof fetch,
): Promise<number> {
  let status: UpdateStatus;
  try {
    status = await updateCall(() => fetchStatusFromHost(base, fetchImpl));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return report(out, 1, { ok: false, code: "update_check_failed", message }, [message]);
  }
  const early = await updateCall(() => gateOnStatus(status, out));
  if (early !== null) return early;

  const version = status.latest as string;
  const preflight = await updateCall(() => hostRequest(
    base,
    fetchImpl,
    "GET",
    `/api/update/preflight?version=${encodeURIComponent(version)}`,
  ));
  if (preflight.status !== 200 || !isPreflight(preflight.body)) {
    const code = codeOf(preflight.body) ?? "update_preflight_failed";
    return report(out, 1, { ok: false, code, status: preflight.status }, [
      `Preflight failed (${preflight.status}${code ? `, ${code}` : ""})`,
    ]);
  }
  const lines = preflightLines(preflight.body);
  if (!parsed.json) for (const line of lines) out.log(line);
  else for (const line of lines) out.error(line);
  if (!preflight.body.ok || preflight.body.blockers.length > 0) {
    return report(
      out,
      1,
      {
        ok: false,
        code: "update_preflight_failed",
        blockers: preflight.body.blockers,
        warnings: preflight.body.warnings,
      },
      parsed.json ? ["Update blocked by preflight."] : [],
    );
  }

  const decision = await updateCall(() => confirmed(
    `Update Stageflow from ${status.current} to ${version}? The Host will restart.`,
    parsed,
    options,
  ));
  if (decision !== "yes") {
    return refuseConfirmation(out, decision, "update");
  }

  const applied = await updateCall(() => hostRequest(base, fetchImpl, "POST", "/api/update/apply", {
    version,
    confirm: version,
  }));
  if (applied.status !== 202) {
    const code = codeOf(applied.body) ?? "update_install_failed";
    const blockers = blockersOf(applied.body);
    return report(
      out,
      code === "update_not_allowed" ? UPDATE_EXIT_NOT_AUTO : 1,
      { ok: false, code, ...(blockers ? { blockers } : {}) },
      [`Host refused the update (${applied.status}, ${code}).`],
    );
  }

  let outcome: UpdateLastOutcome;
  try {
    outcome = await updateCall(() => followHostApply(base, fetchImpl, out, options, version));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return report(out, UPDATE_EXIT_FAILED, { ok: false, code: "update_health_timeout", message }, [message]);
  }
  const code = applyExitCode(outcome.status);
  const payload = outcomePayload(outcome, {
    fromVersion: status.current,
    toVersion: version,
    installMethod: status.installMethod,
  });
  const summary = outcomeSummary(outcome, status.current, version);
  return report(out, code, payload, [summary]);
}

function outcomeSummary(outcome: UpdateLastOutcome, fromVersion: string, toVersion: string): string {
  if (outcome.status === "succeeded") return `Updated from ${fromVersion} to ${toVersion}.`;
  if (outcome.status === "rolled_back") {
    return `Update failed (${outcome.code ?? outcome.step}) and was rolled back to ${outcome.fromVersion ?? fromVersion}.`;
  }
  if (outcome.status === "failed_manual") {
    return outcome.recoveryInstructions ?? "Rollback failed. See the update log for manual recovery commands.";
  }
  if (outcome.status === "cancelled") return "Update cancelled.";
  return `Update ${outcome.status}${outcome.code ? ` (${outcome.code})` : ""}.`;
}

async function applyDirect(
  parsed: ParsedUpdateArgs,
  out: Report,
  options: UpdateCommandOptions,
): Promise<number> {
  const status = await updateCall(() => loadDirectStatus(options));
  const early = await updateCall(() => gateOnStatus(status, out));
  if (early !== null) return early;
  if (status.nodeOk === false) {
    return report(out, 1, { ok: false, code: "node_engine_unsupported", enginesNode: status.enginesNode }, [
      `This Node does not satisfy engines.node (${status.enginesNode ?? "unknown"}).`,
    ]);
  }
  const othersBlocked = refuseOtherInstallProcesses(
    (options.probeInstall ?? (() => probeInstallEnvironmentFromProcess()))(),
    out,
    options,
  );
  if (othersBlocked !== null) return othersBlocked;
  const version = status.latest as string;
  const decision = await updateCall(() => confirmed(
    `Update Stageflow from ${status.current} to ${version}? The Host is not running, so this backs up, installs and verifies without starting it.`,
    parsed,
    options,
  ));
  if (decision !== "yes") return refuseConfirmation(out, decision, "update");

  const home = globalStageflowHome();
  const probe = options.probeInstall ?? (() => probeInstallEnvironmentFromProcess());
  const prefix = probe().globalPrefix;
  if (prefix === null || prefix.trim() === "") {
    return report(out, 1, { ok: false, code: "update_not_allowed" }, [
      "No npm global prefix is available for this install.",
    ]);
  }
  if (updateLockExists(home) || listUpdateJournals(home).some(isInProgressUpdateJournal)) {
    return report(out, 1, { ok: false, code: "update_in_progress" }, [
      "An update is already in progress.",
    ]);
  }

  const updateId = newUpdateId();
  const startedAt = (options.now?.() ?? new Date()).toISOString();
  if (!tryAcquireUpdateLock(home, { updateId, pid: process.pid, startedAt })) {
    return report(out, 1, { ok: false, code: "update_in_progress" }, [
      "An update is already in progress.",
    ]);
  }

  const journal: UpdateJournal = {
    updateId,
    fromVersion: status.current,
    toVersion: version,
    installMethod: status.installMethod,
    step: "backing_up",
    launch: directLaunch(),
    restart: false,
    backupPath: null,
    globalPrefix: prefix,
    updaterPid: null,
    startedAt,
    updatedAt: startedAt,
    outcome: null,
  };
  writeUpdateJournal(home, journal);

  let store: ReturnType<typeof createRunStore> | undefined;
  try {
    const openedStore = createRunStore({ rootDir: home });
    store = openedStore;
    const backup = await updateCall(() => createBackup({
      store: openedStore,
      homeDir: home,
      outPath: path.join(updateDir(home, updateId), "backup.tar.gz"),
      noCredentials: true,
      noArtifacts: true,
      includeMigratedDatabases: true,
      ...(options.now ? { now: options.now } : {}),
    }));
    journal.backupPath = backup.path;
    journal.step = "handing_off";
    journal.updatedAt = (options.now?.() ?? new Date()).toISOString();
    writeUpdateJournal(home, journal);
  } catch (err) {
    const code = err instanceof BackupError && err.code === "backup_insufficient_disk"
      ? "update_disk_low"
      : "update_install_failed";
    const message = err instanceof Error ? err.message : String(err);
    journal.step = "failed";
    journal.outcome = { status: "failed", code, step: "backing_up" };
    journal.updatedAt = new Date().toISOString();
    writeUpdateJournal(home, journal);
    releaseUpdateLock(home, updateId);
    return report(out, UPDATE_EXIT_FAILED, { ok: false, code, updateId, message }, [message]);
  } finally {
    if (store !== undefined) {
      const closeStore = store;
      await updateCall(() => closeStore.close());
    }
  }

  let finished: UpdateJournal | null = null;
  try {
    finished = await updateCall(() => runCopiedUpdater(home, journal, out));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    releaseUpdateLock(home, updateId);
    return report(out, UPDATE_EXIT_FAILED, { ok: false, code: "update_install_failed", updateId, message }, [message]);
  }

  const outcomeStatus = finished?.outcome?.status ?? "failed";
  const code = applyExitCode(outcomeStatus);
  const last: UpdateLastOutcome = {
    updateId,
    status: (finished?.outcome?.status ?? "failed") as UpdateLastOutcome["status"],
    code: finished?.outcome?.code ?? null,
    step: finished?.outcome?.step ?? finished?.step ?? "failed",
    at: finished?.updatedAt ?? new Date().toISOString(),
    fromVersion: finished?.fromVersion ?? status.current,
    toVersion: finished?.toVersion ?? version,
    backupPath: finished?.backupPath ?? journal.backupPath,
  };
  const lines = [outcomeSummary(last, status.current, version)];
  if (outcomeStatus === "succeeded") {
    lines.push("Start the Host with `sf ui` or `sf mcp`.");
  }
  return report(out, code, outcomePayload(last, {
    fromVersion: status.current,
    toVersion: version,
    installMethod: status.installMethod,
  }, outcomeStatus === "succeeded" ? { hostStart: "sf ui" } : {}), lines);
}

async function gateOnStatus(
  status: UpdateStatus,
  out: Report,
): Promise<number | null> {
  if (status.lastCheckError) {
    return report(out, 1, { ok: false, code: status.lastCheckError }, [
      `Update check failed (${status.lastCheckError}).`,
    ]);
  }
  if (!status.checksEnabled) {
    return report(
      out,
      11,
      { ok: false, code: "checks_disabled", reason: status.checksDisabledReason },
      [`Update checks are disabled${status.checksDisabledReason ? ` (${status.checksDisabledReason})` : ""}.`],
    );
  }
  if (!status.available || status.latest === null) {
    return report(out, 0, { ok: true, outcome: "up_to_date", current: status.current, latest: status.latest }, [
      `Already up to date (${status.current}).`,
    ]);
  }
  if (status.capability.kind !== "auto") {
    return report(out, UPDATE_EXIT_NOT_AUTO, notAutoPayload(status), notAutoLines(status));
  }
  return null;
}

function refuseConfirmation(out: Report, decision: "no" | "notty", action: "update" | "rollback"): number {
  if (decision === "notty") {
    const message = action === "rollback"
      ? "Refusing to roll back without --yes because stdin is not a terminal."
      : "Refusing to update without --yes because stdin is not a terminal.";
    return report(out, 1, { ok: false, code: "confirmation_required", message }, [message]);
  }
  const message = action === "rollback" ? "Rollback cancelled." : "Update cancelled.";
  return report(out, 1, { ok: false, code: "confirmation_required", message }, [message]);
}

function isPreflight(body: unknown): body is UpdatePreflightResult {
  if (body === null || typeof body !== "object") return false;
  const record = body as Partial<UpdatePreflightResult>;
  return Array.isArray(record.blockers) && Array.isArray(record.warnings);
}

function codeOf(body: unknown): string | null {
  if (body === null || typeof body !== "object") return null;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function blockersOf(body: unknown): unknown[] | null {
  if (body === null || typeof body !== "object") return null;
  const blockers = (body as { blockers?: unknown }).blockers;
  return Array.isArray(blockers) ? blockers : null;
}

function latestBackupJournal(home: string): UpdateJournal | null {
  for (const journal of listUpdateJournals(home)) {
    const status = journal.outcome?.status;
    // A finished sf update --rollback already restored the newest update; running it again would repeat that restore.
    if (journal.action === "rollback") {
      if (status === "rolled_back" || status === "succeeded") return null;
      continue;
    }
    if (status !== "succeeded" && status !== "failed_manual") continue;
    const backup = journal.backupPath?.trim() ?? "";
    if (backup === "" || !existsSync(backup)) continue;
    return journal;
  }
  return null;
}

async function runRollback(
  parsed: ParsedUpdateArgs,
  out: Report,
  options: UpdateCommandOptions,
): Promise<number> {
  const base = options.hostBaseUrl ?? hostBaseUrl();
  const probe = await updateCall(() => probeHost(options, base));
  if (hostIsThisDirectory(probe)) {
    const message = "A Host is running for this data directory. Stop it, then run sf update --rollback.";
    return report(out, 1, { ok: false, code: "host_running", message }, [message]);
  }

  const descriptor = (options.probeInstall ?? (() => probeInstallEnvironmentFromProcess()))();
  if (descriptor.capability.kind !== "auto") {
    const reason = descriptor.capability.reason;
    return report(
      out,
      UPDATE_EXIT_NOT_AUTO,
      { ok: false, code: "update_not_allowed", installMethod: descriptor.method, reason },
      [`In-place rollback is only available when Stageflow can update this install itself (${descriptor.method}, ${reason}).`],
    );
  }
  if (descriptor.globalPrefix === null || descriptor.globalPrefix.trim() === "") {
    return report(out, 1, { ok: false, code: "update_not_allowed" }, [
      "No npm global prefix is available for this install.",
    ]);
  }
  const othersBlocked = refuseOtherInstallProcesses(descriptor, out, options);
  if (othersBlocked !== null) return othersBlocked;

  const home = globalStageflowHome();
  if (updateLockExists(home) || listUpdateJournals(home).some(isInProgressUpdateJournal)) {
    return report(out, 1, { ok: false, code: "update_in_progress" }, [
      "An update is already in progress.",
    ]);
  }
  const source = latestBackupJournal(home);
  if (!source) {
    const message = "No update backup to roll back. Nothing was changed.";
    return report(out, 1, { ok: false, code: "update_no_backup", message }, [message]);
  }

  const warning =
    `Rolling back to ${source.fromVersion} restores ${source.backupPath}. ` +
    `Runs and changes since the update to ${source.toVersion} will be lost.`;
  if (out.json) out.error(warning);
  else out.log(warning);
  const decision = await updateCall(() => confirmed("Continue with rollback?", parsed, options));
  if (decision !== "yes") return refuseConfirmation(out, decision, "rollback");

  const updateId = newUpdateId();
  const startedAt = (options.now?.() ?? new Date()).toISOString();
  if (!tryAcquireUpdateLock(home, { updateId, pid: process.pid, startedAt })) {
    return report(out, 1, { ok: false, code: "update_in_progress" }, [
      "An update is already in progress.",
    ]);
  }
  const journal: UpdateJournal = {
    updateId,
    fromVersion: source.fromVersion,
    toVersion: source.toVersion,
    installMethod: source.installMethod,
    step: "handing_off",
    launch: directLaunch(),
    restart: false,
    action: "rollback",
    backupPath: source.backupPath,
    globalPrefix: descriptor.globalPrefix,
    updaterPid: null,
    startedAt,
    updatedAt: startedAt,
    outcome: null,
  };
  writeUpdateJournal(home, journal);

  let finished: UpdateJournal | null = null;
  try {
    finished = await updateCall(() => runCopiedUpdater(home, journal, out));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    releaseUpdateLock(home, updateId);
    return report(out, UPDATE_EXIT_FAILED, { ok: false, outcome: "failed", code: "update_rollback_failed", message }, [message]);
  }

  const outcomeStatus = finished?.outcome?.status ?? "failed";
  const code = rollbackExitCode(outcomeStatus);
  const last: UpdateLastOutcome = {
    updateId,
    status: (finished?.outcome?.status ?? "failed") as UpdateLastOutcome["status"],
    code: finished?.outcome?.code ?? (outcomeStatus === "rolled_back" ? null : "update_rollback_failed"),
    step: finished?.outcome?.step ?? finished?.step ?? "failed",
    at: finished?.updatedAt ?? new Date().toISOString(),
    fromVersion: source.fromVersion,
    toVersion: source.toVersion,
    backupPath: source.backupPath,
  };
  const lines = outcomeStatus === "rolled_back"
    ? [
        `Restored ${source.fromVersion} from ${source.backupPath}.`,
        "Start the Host with `sf ui` or `sf mcp`.",
      ]
    : [outcomeSummary(last, source.fromVersion, source.toVersion)];
  return report(
    out,
    code,
    outcomePayload(last, {
      fromVersion: source.fromVersion,
      toVersion: source.toVersion,
      installMethod: source.installMethod,
    }, { ok: outcomeStatus === "rolled_back", action: "rollback" }),
    lines,
  );
}
