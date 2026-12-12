import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import type { ExecResult, ToolAccessMode, ToolExecInput, ToolExecutor } from "../../src/toolExecutor/types.js";

export type FakeToolExecutorCall =
  | { op: "exec"; command: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
  | { op: "readFile"; path: string }
  | { op: "writeFile"; path: string; content: string }
  | { op: "mkdir"; path: string }
  | { op: "access"; path: string; mode?: ToolAccessMode };

export type FakeToolExecutor = ToolExecutor & {
  readonly files: Map<string, string>;
  readonly calls: FakeToolExecutorCall[];
};

function missing(syscall: string, path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, ${syscall} '${path}'`), {
    code: "ENOENT",
  });
}

/** In-memory files, scripted `exec`, and a log of every call. Touches no real file or process. */
export function createFakeToolExecutor(options?: {
  kind?: "host" | "container";
  root?: string;
  files?: Record<string, string>;
  script?: (command: string, cwd: string | undefined) => ExecResult;
}): FakeToolExecutor {
  const kind = options?.kind ?? "host";
  const root = options?.root ?? (kind === "container" ? "/workspace" : "/fake/root");
  const files = new Map(Object.entries(options?.files ?? {}));
  const calls: FakeToolExecutorCall[] = [];
  const script =
    options?.script ?? (() => ({ stdout: "", stderr: "not scripted", exitCode: 127 }));
  return {
    kind,
    workspace: { owner: LOCAL_OWNER, id: "fake", root },
    files,
    calls,
    spawn() {
      throw new Error("the fake executor does not spawn processes");
    },
    async exec(input: ToolExecInput) {
      calls.push({
        op: "exec",
        command: input.command,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      });
      const result = script(input.command, input.cwd);
      if (input.onData) {
        if (result.stdout) input.onData(Buffer.from(result.stdout));
        if (result.stderr) input.onData(Buffer.from(result.stderr));
      }
      return result;
    },
    async readFile(path) {
      calls.push({ op: "readFile", path });
      const text = files.get(path);
      if (text === undefined) throw missing("open", path);
      return Buffer.from(text);
    },
    async writeFile(path, content) {
      calls.push({ op: "writeFile", path, content });
      files.set(path, content);
    },
    async mkdir(path) {
      calls.push({ op: "mkdir", path });
    },
    async access(path, mode) {
      calls.push({ op: "access", path, ...(mode !== undefined ? { mode } : {}) });
      if (!files.has(path)) throw missing("access", path);
    },
  };
}
