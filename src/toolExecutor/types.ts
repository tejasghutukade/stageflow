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
};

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
