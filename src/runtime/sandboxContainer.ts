import { Effect } from "effect";
import { execFile, spawn } from "node:child_process";
import { runEffect } from "../effect/runEffect.js";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  toolExecTimeoutError,
  type ToolProcess,
  type ToolProcessExit,
} from "../toolExecutor/types.js";

export const SANDBOX_CONTAINER_IMAGE_ENV = "STAGEFLOW_STAGE_CONTAINER_IMAGE";
export const SANDBOX_CONTAINER_DOCKER_BIN_ENV =
  "STAGEFLOW_STAGE_CONTAINER_DOCKER_BIN";
/** One host directory bind-mounted read-only into every stage sandbox, at the same path. */
export const STAGE_READONLY_DIR_ENV = "STAGEFLOW_STAGE_READONLY_DIR";

const execFileAsync = promisify(execFile);

/** Docker container names allow only `[a-zA-Z0-9_.-]`. */
export function sanitizeContainerNameSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "-");
}

export function buildContainerName(
  input: { runId: string; stageId: string; attempt?: number },
  suffix: string,
): string {
  const runId = sanitizeContainerNameSegment(input.runId);
  const stageId = sanitizeContainerNameSegment(input.stageId);
  const attempt = input.attempt ?? 1;
  return `stageflow-${runId}-${stageId}-${attempt}-${suffix}`;
}

export type SandboxContainerOptions = {
  image: string;
  dockerBin: string;
};

export function resolveSandboxContainerOptions(
  env: Record<string, string | undefined>,
  override?: { image: string; dockerBin?: string },
): SandboxContainerOptions | undefined {
  if (override) {
    if (!override.image || override.image.trim() === "") {
      throw new Error("sandboxContainer: image must be a non-empty string");
    }
    return { image: override.image, dockerBin: override.dockerBin || "docker" };
  }
  const image = env[SANDBOX_CONTAINER_IMAGE_ENV];
  if (!image || image.trim() === "") return undefined;
  return {
    image,
    dockerBin: env[SANDBOX_CONTAINER_DOCKER_BIN_ENV] || "docker",
  };
}

/** Fixed path inside the sandbox. The daemon owns the volume; we never pass it a path from this process. */
export const SANDBOX_MOUNT_PATH = "/workspace";

export function sandboxVolumeName(containerName: string): string {
  const safe = containerName.replace(/[^A-Za-z0-9_.-]/g, "_");
  return `sf-bash-${safe}`;
}

export function stageReadOnlyDir(
  env: Record<string, string | undefined>,
): string | undefined {
  const raw = env[STAGE_READONLY_DIR_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  return assertStageReadOnlyDir(raw);
}

export function assertStageReadOnlyDir(raw: string): string {
  const trimmed = raw.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`${STAGE_READONLY_DIR_ENV} must be an absolute path`);
  }
  if (trimmed.includes("\0") || trimmed.includes(":")) {
    throw new Error(`${STAGE_READONLY_DIR_ENV} contains a character docker cannot mount`);
  }
  const resolved = path.resolve(trimmed);
  const parts = resolved.split(path.sep).filter((part) => part.length > 0);
  if (parts.length < 3) {
    throw new Error(`${STAGE_READONLY_DIR_ENV} is too broad`);
  }
  return resolved;
}

export async function assertStageReadOnlyDirExists(dir: string): Promise<void> {
  let info;
  try {
    info = await stat(dir);
  } catch {
    throw new Error(`read-only folder is not available: ${dir}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`read-only folder is not a directory: ${dir}`);
  }
}

export function buildStartContainerArgs(params: {
  image: string;
  containerName: string;
  readOnlyDir?: string;
}): string[] {
  const { image, containerName } = params;
  const args = [
    "run",
    "-d",
    "--name",
    containerName,
    "-v",
    `${sandboxVolumeName(containerName)}:${SANDBOX_MOUNT_PATH}`,
  ];
  if (params.readOnlyDir !== undefined) {
    const dir = assertStageReadOnlyDir(params.readOnlyDir);
    args.push("-v", `${dir}:${dir}:ro`);
  }
  args.push("-w", SANDBOX_MOUNT_PATH, image, "sleep", "infinity");
  return args;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err) {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim().length > 0) return stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

export async function startSandboxContainer(params: {
  image: string;
  runId: string;
  stageId: string;
  attempt?: number;
  dockerBin?: string;
  readOnlyDir?: string;
}): Promise<{ containerName: string }> {
  const containerName = buildContainerName(
    { runId: params.runId, stageId: params.stageId, attempt: params.attempt },
    randomUUID().slice(0, 8),
  );
  if (params.readOnlyDir !== undefined) {
    await assertStageReadOnlyDirExists(params.readOnlyDir);
  }
  const args = buildStartContainerArgs({
    image: params.image,
    containerName,
    ...(params.readOnlyDir !== undefined ? { readOnlyDir: params.readOnlyDir } : {}),
  });
  try {
    await execFileAsync(params.dockerBin ?? "docker", args);
  } catch (err) {
    throw new Error(`failed to start sandbox container: ${errorMessage(err)}`);
  }
  return { containerName };
}

const NO_SUCH_CONTAINER_PATTERN = /no such container/i;
const NO_SUCH_VOLUME_PATTERN = /no such volume/i;

export async function stopSandboxContainer(params: {
  containerName: string;
  dockerBin?: string;
}): Promise<void> {
  try {
    await execFileAsync(params.dockerBin ?? "docker", [
      "rm",
      "-f",
      params.containerName,
    ]);
  } catch (err) {
    const stderr = stderrOf(err);
    if (!NO_SUCH_CONTAINER_PATTERN.test(stderr)) {
      throw new Error(`failed to stop sandbox container: ${errorMessage(err)}`);
    }
  }
  try {
    await execFileAsync(params.dockerBin ?? "docker", [
      "volume",
      "rm",
      sandboxVolumeName(params.containerName),
    ]);
  } catch (err) {
    const stderr = stderrOf(err);
    if (NO_SUCH_VOLUME_PATTERN.test(stderr)) return;
    throw new Error(`failed to remove sandbox volume: ${errorMessage(err)}`);
  }
}

function stderrOf(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err) {
    return String((err as { stderr?: unknown }).stderr ?? "");
  }
  return "";
}

export type SandboxExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

/** Where a remote browser's agent-browser session keeps its socket and empty config inside the sandbox. */
export const SANDBOX_BROWSER_DIR = "/tmp/sf-agent-browser";
const SANDBOX_BROWSER_KEYS = ["AGENT_BROWSER_CDP", "AGENT_BROWSER_SESSION", "AGENT_BROWSER_PIN_TAB", "AGENT_BROWSER_IDLE_TIMEOUT_MS"] as const;

function isLoopbackAddress(address: string): boolean {
  try {
    const host = new URL(address).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host.startsWith("127.");
  } catch {
    return true;
  }
}

/**
 * The stage's browser env as the sandbox needs it, or undefined. Only a remote browser (a CDP address
 * that is not this machine) is reachable from the sandbox; its socket and config move to sandbox paths.
 */
export function sandboxBrowserEnv(env: Record<string, string | undefined>): Record<string, string> | undefined {
  const cdp = env.AGENT_BROWSER_CDP;
  if (cdp === undefined || cdp === "" || isLoopbackAddress(cdp)) return undefined;
  const out: Record<string, string> = {};
  for (const key of SANDBOX_BROWSER_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  const socket = env.AGENT_BROWSER_SOCKET_DIR !== undefined ? path.basename(env.AGENT_BROWSER_SOCKET_DIR) : "default";
  out.AGENT_BROWSER_SOCKET_DIR = `${SANDBOX_BROWSER_DIR}/${socket.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  out.AGENT_BROWSER_CONFIG = `${SANDBOX_BROWSER_DIR}/empty.json`;
  return out;
}

/** The browser env an in-process stage's local shell lacks (a stage worker already has it in `process.env`), or undefined. */
export function inProcessBrowserEnv(
  browserEnv: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (browserEnv === undefined) return undefined;
  return Object.entries(browserEnv).some(([name, value]) => env[name] !== value) ? browserEnv : undefined;
}

/**
 * Runs before a command that carries a browser env: the empty config agent-browser reads instead of
 * ./agent-browser.json, and an `agent-browser` wrapper that starts the session's daemon once, under a
 * lock, before the first command. Only the lock holder starts the daemon. A command
 * that did not get the lock waits for the socket and never starts a second one.
 */
const BROWSER_PREAMBLE = [
  `mkdir -p -m 700 ${SANDBOX_BROWSER_DIR} && { [ -e ${SANDBOX_BROWSER_DIR}/empty.json ] || printf '{}\\n' > ${SANDBOX_BROWSER_DIR}/empty.json; }`,
  `agent-browser() {`,
  `  local dir="\${AGENT_BROWSER_SOCKET_DIR:-}" sock="\${AGENT_BROWSER_SOCKET_DIR:-}/\${AGENT_BROWSER_SESSION:-default}.sock"`,
  `  if [ -n "$dir" ] && [ ! -S "$sock" ]; then`,
  `    mkdir -p -m 700 "$dir"`,
  `    local lock="$dir/.start.lock" i=0`,
  `    if mkdir "$lock" 2>/dev/null; then`,
  `      [ -S "$sock" ] || command agent-browser get url >/dev/null 2>&1 || true`,
  `      rmdir "$lock"`,
  `    else`,
      `      while [ ! -S "$sock" ] && [ "$i" -lt 300 ]; do sleep 0.1; i=$((i + 1)); done`,
  `    fi`,
  `  fi`,
  `  command agent-browser "$@"`,
  `}`,
  `export -f agent-browser`,
  ``,
].join("\n");

function sandboxContainerIo<A>(run: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

const MAX_EXEC_BUFFER_BYTES = 8 * 1024 * 1024;
/** How much a truncating exec reads before it gives up: the command is never cut off at the cap it keeps. */
const MAX_TRUNCATED_READ_BYTES = 64 * 1024 * 1024;

function firstBytes(text: string, bytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  return buffer.byteLength <= bytes ? text : buffer.subarray(0, bytes).toString("utf8");
}

/**
 * Removes a command's pid file. With `kill`, first stops what it names: a timed-out command keeps
 * running in the container after its local `docker exec` client is gone.
 */
// No `--` before the group id: dash, Debian's sh, rejects it.
function clearSandboxPid(
  containerName: string,
  dockerBin: string | undefined,
  pidFile: string,
  kill: boolean,
): void {
  const stop = kill ? `p="$(cat ${pidFile} 2>/dev/null)"; [ -n "$p" ] && { kill -9 "-$p" 2>/dev/null || kill -9 "$p"; }; ` : "";
  execFile(dockerBin ?? "docker", ["exec", containerName, "sh", "-c", `${stop}rm -f ${pidFile}`], { timeout: 15_000 }, () => {});
}

export async function execInSandboxContainerWork(params: {
  containerName: string;
  command: string;
  dockerBin?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Per stream; default 8 MiB. More output fails the command unless `truncateOutput` is set. */
  maxOutputBytes?: number;
  truncateOutput?: boolean;
}): Promise<SandboxExecResult> {
  const names = Object.keys(params.env ?? {}).filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name));
  const command = names.includes("AGENT_BROWSER_CONFIG") ? BROWSER_PREAMBLE + params.command : params.command;
  // A timed command records its pid so a timeout can stop it in the container, not only the client.
  const pidFile = params.timeoutMs !== undefined ? `/tmp/sf-proc-${randomUUID()}.pid` : undefined;
  const program =
    pidFile !== undefined
      ? ["sh", "-c", sandboxSpawnScript(pidFile), "sh", "bash", "-c", command]
      : ["bash", "-c", command];
  const args = ["exec", ...names.flatMap((name) => ["-e", name]), "-w", SANDBOX_MOUNT_PATH, params.containerName, ...program];
  const keep = params.maxOutputBytes ?? MAX_EXEC_BUFFER_BYTES;
  const truncate = params.truncateOutput === true;
  const trim = (text: string) => (truncate ? firstBytes(text, keep) : text);
  try {
    const { stdout, stderr } = await execFileAsync(params.dockerBin ?? "docker", args, {
      maxBuffer: truncate ? Math.max(keep, MAX_TRUNCATED_READ_BYTES) : keep,
      ...(names.length > 0 ? { env: { ...process.env, ...params.env } } : {}),
      ...(params.timeoutMs !== undefined ? { timeout: params.timeoutMs } : {}),
    });
    if (pidFile !== undefined) clearSandboxPid(params.containerName, params.dockerBin, pidFile, false);
    return { stdout: trim(stdout), stderr: trim(stderr), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
    const timedOut =
      params.timeoutMs !== undefined && e.killed === true && e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    if (pidFile !== undefined) clearSandboxPid(params.containerName, params.dockerBin, pidFile, timedOut);
    if (timedOut) throw toolExecTimeoutError(params.timeoutMs!);
    if (typeof e.code !== "number") {
      throw new Error(`failed to exec in sandbox container: ${errorMessage(err)}`);
    }
    return { stdout: trim(e.stdout ?? ""), stderr: trim(e.stderr ?? ""), exitCode: e.code };
  }
}

/**
 * With `setsid`, the program leads its own process group and `kill()` stops all of it. Without it
 * (some minimal images), only the program itself is stopped.
 */
function sandboxSpawnScript(pidFile: string): string {
  const record = `echo $$ > ${pidFile}; exec "$@"`;
  return [
    `if setsid -w true 2>/dev/null; then exec setsid -w sh -c '${record}' sh "$@"; fi`,
    record,
  ].join("\n");
}

/**
 * Starts `command args...` in the container with piped stdio (`docker exec -i`). The program records
 * its pid inside the container, so `kill()` stops it there too, not only the local `docker` client.
 */
export function spawnInSandboxContainer(params: {
  containerName: string;
  command: string;
  args: readonly string[];
  cwd?: string;
  dockerBin?: string;
  /** Passed by name (`-e NAME`), so values never appear in the docker command line. */
  env?: Record<string, string>;
}): ToolProcess {
  const dockerBin = params.dockerBin ?? "docker";
  const pidFile = `/tmp/sf-proc-${randomUUID()}.pid`;
  const names = Object.keys(params.env ?? {}).filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name));
  const child = spawn(
    dockerBin,
    [
      "exec",
      "-i",
      ...names.flatMap((name) => ["-e", name]),
      "-w",
      params.cwd ?? SANDBOX_MOUNT_PATH,
      params.containerName,
      "sh",
      "-c",
      sandboxSpawnScript(pidFile),
      "sh",
      params.command,
      ...params.args,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      ...(names.length > 0 ? { env: { ...process.env, ...params.env } } : {}),
    },
  );
  child.stdin.on("error", () => {});
  let done = false;
  const exited = new Promise<ToolProcessExit>((resolve) => {
    child.once("error", (error: Error & { code?: string }) => resolve({ exitCode: null, signal: null, error }));
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  const inContainer = (script: string) => {
    execFile(dockerBin, ["exec", params.containerName, "sh", "-c", script], () => {});
  };
  void exited.then(() => {
    done = true;
    inContainer(`rm -f ${pidFile}`);
  });
  let killed = false;
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    wait: () => exited,
    kill: () => {
      if (killed) return;
      killed = true;
      if (!done) {
        inContainer(
          `p="$(cat ${pidFile} 2>/dev/null)"; [ -n "$p" ] && { kill -9 "-$p" 2>/dev/null || kill -9 "$p"; }; rm -f ${pidFile}`,
        );
      }
      child.kill("SIGKILL");
    },
  };
}

export async function execInSandboxContainer(params: {
  containerName: string;
  command: string;
  dockerBin?: string;
  timeoutMs?: number;
  /** Passed by name (`-e NAME`), so values never appear in the docker command line. */
  env?: Record<string, string>;
}): Promise<SandboxExecResult> {
  return runEffect(sandboxContainerIo(() => execInSandboxContainerWork(params)));
}

export async function copyToSandboxContainer(params: {
  containerName: string;
  hostPath: string;
  containerPath: string;
  dockerBin?: string;
  contents?: boolean;
}): Promise<void> {
  const src = params.contents ? `${params.hostPath}/.` : params.hostPath;
  await dockerCp(params.dockerBin, src, `${params.containerName}:${params.containerPath}`, "into");
}

export async function copyFromSandboxContainer(params: {
  containerName: string;
  containerPath: string;
  hostPath: string;
  dockerBin?: string;
  contents?: boolean;
}): Promise<void> {
  const src = params.contents
    ? `${params.containerName}:${params.containerPath}/.`
    : `${params.containerName}:${params.containerPath}`;
  await dockerCp(params.dockerBin, src, params.hostPath, "from");
}

async function dockerCp(
  dockerBin: string | undefined,
  src: string,
  dest: string,
  direction: "into" | "from",
): Promise<void> {
  try {
    await execFileAsync(dockerBin ?? "docker", ["cp", src, dest]);
  } catch (err) {
    throw new Error(`failed to copy ${direction} sandbox: ${errorMessage(err)}`);
  }
}
