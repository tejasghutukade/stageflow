import type { Readable, Writable } from "node:stream";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { SandboxExecResult } from "../runtime/sandboxContainer.js";

export type ToolWorkspace = {
  owner: OwnerScope;
  id: string;
  /** Host mode: the stage's working directory. Container mode: `/workspace`. */
  root: string;
};

export type ExecResult = SandboxExecResult;

export type ToolExecInput = {
  command: string;
  /** Default: `workspace.root`. */
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Streams stdout and stderr chunks as they arrive. When given, the local executor
   * delivers output here only and returns empty `stdout` and `stderr`.
   */
  onData?: (chunk: Buffer) => void;
  /** Base environment for the command. Local executor only; a container uses its own `shellEnv`. */
  env?: NodeJS.ProcessEnv;
  /** Most bytes kept from stdout, and from stderr. Default 8 MiB. More output fails the command. */
  maxOutputBytes?: number;
  /** Keep the first `maxOutputBytes` of each stream and drop the rest instead of failing. */
  truncateOutput?: boolean;
};

export type ToolSpawnInput = {
  command: string;
  args: readonly string[];
  /** Default: `workspace.root`. */
  cwd?: string;
  /** Local executor: the whole environment (default: none). Container executor: added to the process by name. */
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the process. */
  signal?: AbortSignal;
};

export type ToolProcessExit = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The process could not start (for example `ENOENT` for a missing program). */
  error?: Error & { code?: string };
};

/** A long-lived process started by {@link ToolExecutor.spawn}. */
export interface ToolProcess {
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Resolves once the process has exited; never rejects. */
  wait(): Promise<ToolProcessExit>;
  /** Kills the process and everything it started. Safe to call more than once. */
  kill(): void;
}

/** `read`: the file must be readable. `readwrite`: readable and writable. */
export type ToolAccessMode = "read" | "readwrite";

/**
 * Workspace I/O behind the agent's file and shell tools. Paths are absolute in the executor's own
 * namespace. The executor does no path policy: confinement stays in the tool layer.
 */
export interface ToolExecutor {
  readonly kind: "host" | "container";
  readonly workspace: ToolWorkspace;
  exec(input: ToolExecInput): Promise<ExecResult>;
  /** Starts a long-lived process with piped stdin, stdout and stderr. */
  spawn(input: ToolSpawnInput): ToolProcess;
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, content: string): Promise<void>;
  /** Recursive. */
  mkdir(path: string): Promise<void>;
  /** Rejects like `fs.access` when the path is missing. */
  access(path: string, mode?: ToolAccessMode): Promise<void>;
}

export function toolExecTimeoutError(
  timeoutMs: number,
): Error & { code: "timeout" } {
  return Object.assign(new Error(`timeout:${timeoutMs / 1000}`), {
    code: "timeout" as const,
  });
}
