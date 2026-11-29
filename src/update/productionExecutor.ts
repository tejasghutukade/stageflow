import { childEnvWithOriginalTelemetryEnv } from "../telemetry/envSnapshot.js";
import { spawn as spawnDefault, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { UpdateExecutor, UpdateHandOff } from "./executor.js";

export const UPDATER_SCRIPT_NAME = "updater.mjs";
export const UPDATE_LOG_NAME = "update.log";

export function updaterScriptSource(): string {
  const beside = fileURLToPath(new URL("./detachedUpdater.mjs", import.meta.url));
  if (existsSync(beside)) return beside;
  const fromSrc = path.resolve(process.cwd(), "src/update/detachedUpdater.mjs");
  if (existsSync(fromSrc)) return fromSrc;
  throw new Error("detached updater script is missing from the package");
}

export function copyUpdaterScript(updateDirectory: string, source = updaterScriptSource()): string {
  mkdirSync(updateDirectory, { recursive: true, mode: 0o700 });
  const dest = path.join(updateDirectory, UPDATER_SCRIPT_NAME);
  copyFileSync(source, dest);
  chmodSync(dest, 0o600);
  return dest;
}

export type UpdateHandoffDeps = {
  execPath?: string;
  spawnImpl?: typeof spawnDefault;
  stopHost?: () => Promise<void>;
  exit?: (code: number) => void;
};

function waitForExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => resolve(code ?? 1));
    child.once("error", () => resolve(1));
  });
}

export async function runUpdaterScript(
  updateDir: string,
  options: {
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    onOutput?: (text: string) => void;
  } = {},
): Promise<number> {
  const script = copyUpdaterScript(updateDir);
  const child = spawnDefault(options.execPath ?? process.execPath, [script], {
    cwd: updateDir,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const forward = (chunk: Buffer | string) => {
    options.onOutput?.(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);
  return waitForExit(child);
}

export async function executeUpdateHandOff(
  request: UpdateHandOff,
  deps: UpdateHandoffDeps = {},
): Promise<void> {
  const script = copyUpdaterScript(request.updateDir);
  const spawnImpl = deps.spawnImpl ?? spawnDefault;
  const execPath = deps.execPath ?? process.execPath;
  const exit = deps.exit ?? ((code: number) => {
    process.exit(code);
  });
  const mode = request.launch.mode === "attached" ? "attached" : "detached";
  const logPath = path.join(request.updateDir, UPDATE_LOG_NAME);
  const logFd = mode === "detached" ? openSync(logPath, "a", 0o600) : null;
  if (logFd !== null) chmodSync(logPath, 0o600);
  let child: ChildProcess;
  try {
    child = spawnImpl(execPath, [script], {
      cwd: request.updateDir,
      env: childEnvWithOriginalTelemetryEnv(),
      detached: mode === "detached",
      stdio: mode === "attached" ? "inherit" : ["ignore", logFd, logFd],
      windowsHide: true,
    });
  } finally {
    if (logFd !== null) closeSync(logFd);
  }
  if (child.pid === undefined) {
    throw new Error("updater did not start");
  }
  if (mode === "detached") child.unref();
  if (mode === "attached") {
    const forward = (signal: NodeJS.Signals) => {
      try { child.kill(signal); } catch { /* already gone */ }
    };
    process.on("SIGINT", () => forward("SIGINT"));
    process.on("SIGTERM", () => forward("SIGTERM"));
  }
  try {
    await deps.stopHost?.();
  } catch {
    // the updater is already running; the host still has to leave
  }
  if (mode === "detached") {
    exit(0);
    return;
  }
  exit(await waitForExit(child));
}

export class ProductionUpdateExecutor implements UpdateExecutor {
  private stopHost: (() => Promise<void>) | null = null;

  bindStop(stop: () => Promise<void>): void {
    this.stopHost = stop;
  }

  handOff(request: UpdateHandOff): Promise<void> {
    return executeUpdateHandOff(request, {
      ...(this.stopHost ? { stopHost: this.stopHost } : {}),
    });
  }
}
