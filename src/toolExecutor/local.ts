import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import { getAgentDir, getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { withDeadline } from "../effect/time.js";
import {
  toolExecTimeoutError,
  type ExecResult,
  type ToolAccessMode,
  type ToolExecInput,
  type ToolExecutor,
  type ToolProcess,
  type ToolProcessExit,
  type ToolSpawnInput,
  type ToolWorkspace,
} from "./types.js";

export type LocalSpawnContext = {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
};

/** Runs before every command; the stage browser env is added here. */
export type LocalSpawnHook = (context: LocalSpawnContext) => LocalSpawnContext;

const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const EXIT_STDIO_GRACE_MS = 100;

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function io<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(Effect.tryPromise({ try: run, catch: toError }));
}

/** The environment Pi's bash tool starts a command with: `process.env` plus Pi's bin directory on PATH. */
export function localShellEnv(): NodeJS.ProcessEnv {
  const binDir = join(getAgentDir(), "bin");
  const pathKey =
    Object.keys(process.env).find((key) => key.toLowerCase() === "path") ??
    "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const hasBinDir = currentPath
    .split(delimiter)
    .filter(Boolean)
    .includes(binDir);
  return {
    ...process.env,
    [pathKey]: hasBinDir
      ? currentPath
      : [binDir, currentPath].filter(Boolean).join(delimiter),
  };
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    child.kill();
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Resolves with the exit code once the shell is gone and its pipes have gone quiet. A detached
 * descendant that still holds a pipe does not keep the command waiting (same rule as Pi's bash tool).
 */
function collect(
  child: ChildProcess,
  onData: ((chunk: Buffer) => void) | undefined,
  limit: { bytes: number; truncate: boolean },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let idleTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
    };
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      const signalCode = child.signalCode;
      resolve({
        stdout: text(out),
        stderr: text(err),
        exitCode:
          code ??
          (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1),
      });
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      reject(error);
    };
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };
    const maybeFinalize = () => {
      if (exited && !settled && stdoutEnded && stderrEnded) finalize(exitCode);
    };
    const onChunk = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (exited && !settled) armIdleTimer();
      if (onData) {
        onData(chunk);
        return;
      }
      const chunks = stream === "stdout" ? out : err;
      const kept = stream === "stdout" ? outBytes : errBytes;
      if (kept + chunk.length > limit.bytes) {
        if (!limit.truncate)
          return fail(new Error(`${stream} maxBuffer length exceeded`));
        if (kept < limit.bytes) chunks.push(chunk.subarray(0, limit.bytes - kept));
        if (stream === "stdout") outBytes = limit.bytes;
        else errBytes = limit.bytes;
        return;
      }
      chunks.push(chunk);
      if (stream === "stdout") outBytes += chunk.length;
      else errBytes += chunk.length;
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalize();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalize();
    };
    const onError = (error: Error) => fail(error);
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalize();
      if (!settled) armIdleTimer();
    };
    const onClose = (code: number | null) => finalize(code);

    child.stdout?.on("data", onChunk("stdout"));
    child.stderr?.on("data", onChunk("stderr"));
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

const TIMED_OUT = Symbol("timed out");

/** Drops groups whose members are all gone, so a recycled pid is never signalled. */
function pruneEndedGroups(groups: Set<number>): void {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, 0);
    } catch {
      groups.delete(pgid);
    }
  }
}

function execEffect(
  input: ToolExecInput,
  root: string,
  spawnHook: LocalSpawnHook | undefined,
  groups: Set<number>,
): Effect.Effect<ExecResult, Error> {
  const base = Effect.scoped(
    Effect.gen(function* () {
      const requested: LocalSpawnContext = {
        command: input.command,
        cwd: input.cwd ?? root,
        env: input.env ?? localShellEnv(),
      };
      const context = spawnHook ? spawnHook(requested) : requested;
      yield* Effect.tryPromise({
        try: () => access(context.cwd, constants.F_OK),
        catch: () =>
          new Error(
            `Working directory does not exist: ${context.cwd}\nCannot execute bash commands.`,
          ),
      });
      const shell = getShellConfig();
      const transport = shell.commandTransport ?? "argv";
      const fromStdin = transport === "stdin";
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            spawn(
              shell.shell,
              transport === "argv" ? [...shell.args, context.command] : shell.args,
              {
                cwd: context.cwd,
                detached: process.platform !== "win32",
                // Git Bash on Windows reads the command from this variable, not from its arguments.
                env: transport === "env" ? { ...context.env, [SHELL_COMMAND_ENV_VAR]: context.command } : context.env,
                stdio: [fromStdin ? "pipe" : "ignore", "pipe", "pipe"],
                windowsHide: true,
              },
            ),
          catch: toError,
        }).pipe(
          Effect.tap((spawned) =>
            Effect.sync(() => {
              if (spawned.pid !== undefined && process.platform !== "win32") {
                pruneEndedGroups(groups);
                groups.add(spawned.pid);
              }
            }),
          ),
        ),
        (spawned) =>
          Effect.sync(() => {
            if (running(spawned)) killTree(spawned);
          }),
      );
      if (fromStdin) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(context.command);
      }
      return yield* Effect.tryPromise({
        try: () =>
          collect(child, input.onData, {
            bytes: input.maxOutputBytes ?? MAX_BUFFER_BYTES,
            truncate: input.truncateOutput === true,
          }),
        catch: toError,
      });
    }),
  );
  const { timeoutMs } = input;
  if (timeoutMs === undefined) return base;
  return withDeadline<ExecResult, Error, typeof TIMED_OUT>(
    base,
    timeoutMs,
    () => TIMED_OUT,
  ).pipe(
    Effect.flatMap((result) =>
      result === TIMED_OUT
        ? Effect.fail(toolExecTimeoutError(timeoutMs))
        : Effect.succeed(result),
    ),
  );
}

function spawnProcess(
  input: ToolSpawnInput,
  root: string,
  groups: Set<number>,
): ToolProcess {
  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd ?? root,
    env: input.env ?? {},
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (child.pid !== undefined && process.platform !== "win32") {
    pruneEndedGroups(groups);
    groups.add(child.pid);
  }
  child.stdin.on("error", () => {});
  const exited = new Promise<ToolProcessExit>((resolve) => {
    child.once("error", (error: Error & { code?: string }) =>
      resolve({ exitCode: null, signal: null, error }),
    );
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  const kill = () => killTree(child);
  if (input.signal) {
    if (input.signal.aborted) kill();
    else input.signal.addEventListener("abort", kill, { once: true });
    void exited.then(() => input.signal?.removeEventListener("abort", kill));
  }
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    wait: () => exited,
    kill,
  };
}

/** A host executor that can also kill everything it started, background processes included. */
export type LocalToolExecutor = ToolExecutor & {
  /** SIGKILLs the process group of every command this executor spawned. A group that has already ended is skipped. */
  killProcessGroups(): void;
};

export function createLocalToolExecutor(options: {
  workspace: ToolWorkspace;
  spawnHook?: LocalSpawnHook;
}): LocalToolExecutor {
  const { workspace, spawnHook } = options;
  const groups = new Set<number>();
  return {
    kind: "host",
    workspace,
    exec: (input) =>
      runEffect(
        execEffect(input, workspace.root, spawnHook, groups),
        input.signal ? { signal: input.signal } : undefined,
      ),
    spawn: (input) => spawnProcess(input, workspace.root, groups),
    killProcessGroups: () => {
      pruneEndedGroups(groups);
      for (const pgid of groups) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          // the group is already gone
        }
      }
      groups.clear();
    },
    readFile: (path) => io(() => readFile(path)),
    writeFile: (path, content) => io(() => writeFile(path, content, "utf-8")),
    mkdir: (path) =>
      io(() => mkdir(path, { recursive: true }).then(() => undefined)),
    access: (path, mode: ToolAccessMode = "read") =>
      io(() =>
        access(
          path,
          mode === "readwrite"
            ? constants.R_OK | constants.W_OK
            : constants.R_OK,
        ),
      ),
  };
}
