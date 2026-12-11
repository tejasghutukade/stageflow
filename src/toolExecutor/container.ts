import { Effect } from "effect";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runEffect } from "../effect/runEffect.js";
import {
  copyToSandboxContainer,
  execInSandboxContainerWork,
  type SandboxExecResult,
} from "../runtime/sandboxContainer.js";
import { shellQuote } from "../runtime/shellQuote.js";
import type { ToolAccessMode, ToolExecutor, ToolWorkspace } from "./types.js";

export type ContainerExecute = (params: {
  containerName: string;
  command: string;
  dockerBin?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}) => Promise<SandboxExecResult>;

function io<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

function requireExec(result: SandboxExecResult, fallback: string): void {
  if (result.exitCode === 0) return;
  const detail = result.stderr.trim() || result.stdout.trim();
  throw new Error(detail || fallback);
}

export function createContainerToolExecutor(options: {
  workspace: ToolWorkspace;
  containerName: string;
  dockerBin?: string;
  /** Env every `exec` gets inside the container (a remote browser's settings). */
  shellEnv?: Record<string, string>;
  execute?: ContainerExecute;
}): ToolExecutor {
  const { workspace, containerName, dockerBin, shellEnv } = options;
  const execute = options.execute ?? execInSandboxContainerWork;
  const run = (
    command: string,
    extra?: { timeoutMs?: number; env?: Record<string, string> },
  ) =>
    execute({
      containerName,
      dockerBin,
      command,
      ...(extra?.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
      ...(extra?.env !== undefined ? { env: extra.env } : {}),
    });
  return {
    kind: "container",
    workspace,
    exec: (input) =>
      io(async () => {
        const command =
          input.cwd !== undefined && input.cwd !== workspace.root
            ? `cd ${shellQuote(input.cwd)} && ${input.command}`
            : input.command;
        const result = await run(command, {
          ...(input.timeoutMs !== undefined
            ? { timeoutMs: input.timeoutMs }
            : {}),
          ...(shellEnv !== undefined ? { env: shellEnv } : {}),
        });
        if (input.onData) {
          if (result.stdout.length > 0)
            input.onData(Buffer.from(result.stdout));
          if (result.stderr.length > 0)
            input.onData(Buffer.from(result.stderr));
        }
        return result;
      }),
    readFile: (containerPath) =>
      io(async () => {
        const quoted = shellQuote(containerPath);
        const result = await run(
          `if [ ! -f ${quoted} ]; then echo "No such file: ${containerPath}" >&2; exit 1; fi; base64 < ${quoted}`,
        );
        requireExec(result, `failed to read ${containerPath}`);
        return Buffer.from(result.stdout, "base64");
      }),
    writeFile: (containerPath, content) =>
      io(async () => {
        const scratch = await mkdtemp(path.join(tmpdir(), "sf-sandbox-write-"));
        const payload = path.join(scratch, "payload");
        try {
          await writeFile(payload, content);
          await copyToSandboxContainer({
            containerName,
            dockerBin,
            hostPath: payload,
            containerPath,
          });
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }),
    mkdir: (containerPath) =>
      io(async () => {
        const result = await run(`mkdir -p -- ${shellQuote(containerPath)}`);
        requireExec(result, `failed to create ${containerPath}`);
      }),
    access: (containerPath, mode: ToolAccessMode = "read") =>
      io(async () => {
        const quoted = shellQuote(containerPath);
        const test =
          mode === "readwrite"
            ? `test -r ${quoted} && test -w ${quoted}`
            : `test -r ${quoted}`;
        const result = await run(test);
        if (result.exitCode === 0) return;
        const missing = (await run(`test -e ${quoted}`)).exitCode !== 0;
        throw Object.assign(
          new Error(
            missing
              ? `ENOENT: no such file or directory, access '${containerPath}'`
              : `EACCES: permission denied, access '${containerPath}'`,
          ),
          { code: missing ? "ENOENT" : "EACCES" },
        );
      }),
  };
}
