import path from "node:path";
import type { OwnerScope } from "../owner/ownerScope.js";
import { createContainerToolExecutor } from "../toolExecutor/container.js";
import type { SandboxExecResult } from "./sandboxContainer.js";
import { SANDBOX_MOUNT_PATH } from "./sandboxContainer.js";
import { shellQuote } from "./shellQuote.js";
import type { ToolExecutor } from "../toolExecutor/types.js";

export { shellQuote };

export class SandboxPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxPathError";
  }
}

function normalizeSandboxCandidate(inputPath: string): string {
  if (typeof inputPath !== "string" || inputPath.trim() === "") {
    throw new SandboxPathError("path must be a non-empty string");
  }
  if (inputPath.includes("\0") || inputPath.startsWith("~")) {
    throw new SandboxPathError("path escapes the sandbox");
  }
  const slashes = inputPath.replaceAll("\\", "/");
  return slashes.startsWith("/")
    ? path.posix.normalize(slashes)
    : path.posix.normalize(path.posix.join(SANDBOX_MOUNT_PATH, slashes));
}

function underSandboxRoot(candidate: string, root: string): boolean {
  const normalized = path.posix.normalize(root.replaceAll("\\", "/"));
  return candidate === normalized || candidate.startsWith(`${normalized}/`);
}

/** Resolve a tool path onto the sandbox mount. Host absolutes and `..` escapes are rejected. */
export function confineSandboxPath(inputPath: string): string {
  const joined = normalizeSandboxCandidate(inputPath);
  if (!underSandboxRoot(joined, SANDBOX_MOUNT_PATH)) {
    throw new SandboxPathError("path escapes the sandbox");
  }
  return joined;
}

/**
 * Same rejection rules as {@link confineSandboxPath}. Search may also name the
 * read-only mount when one is present. Read, write, and edit stay on /workspace.
 */
export function confineSandboxSearchPath(inputPath: string, readonlyDir?: string): string {
  const joined = normalizeSandboxCandidate(inputPath);
  if (underSandboxRoot(joined, SANDBOX_MOUNT_PATH)) return joined;
  if (readonlyDir !== undefined && underSandboxRoot(joined, readonlyDir)) return joined;
  throw new SandboxPathError("path escapes the sandbox");
}

export type SandboxFileTarget = {
  owner: OwnerScope;
  containerName: string;
  dockerBin?: string;
  /** Env the stage's shell commands get inside the sandbox (a remote browser's settings); see `sandboxBrowserEnv`. */
  shellEnv?: Record<string, string>;
};

function assertFilePath(containerPath: string): void {
  if (containerPath === SANDBOX_MOUNT_PATH) {
    throw new SandboxPathError("path must name a file under /workspace");
  }
}

function isToolExecutor(target: SandboxFileTarget | ToolExecutor): target is ToolExecutor {
  return "exec" in target;
}

function executorFor(target: SandboxFileTarget | ToolExecutor): ToolExecutor {
  if (isToolExecutor(target)) return target;
  return createContainerToolExecutor({
    workspace: { owner: target.owner, id: target.containerName, root: SANDBOX_MOUNT_PATH },
    containerName: target.containerName,
    dockerBin: target.dockerBin,
    shellEnv: target.shellEnv,
  });
}

export async function readSandboxFile(
  target: SandboxFileTarget | ToolExecutor,
  inputPath: string,
): Promise<string> {
  const containerPath = confineSandboxPath(inputPath);
  assertFilePath(containerPath);
  return (await executorFor(target).readFile(containerPath)).toString("utf8");
}

async function writeConfined(executor: ToolExecutor, containerPath: string, content: string): Promise<void> {
  await executor.mkdir(path.posix.dirname(containerPath));
  await executor.writeFile(containerPath, content);
}

export async function writeSandboxFile(
  target: SandboxFileTarget | ToolExecutor,
  inputPath: string,
  content: string,
): Promise<void> {
  const containerPath = confineSandboxPath(inputPath);
  assertFilePath(containerPath);
  await writeConfined(executorFor(target), containerPath, content);
}

export async function editSandboxFile(
  target: SandboxFileTarget | ToolExecutor,
  inputPath: string,
  edits: readonly { oldText: string; newText: string }[],
): Promise<void> {
  if (edits.length === 0) {
    throw new Error("edits must contain at least one replacement");
  }
  const executor = executorFor(target);
  const original = await readSandboxFile(executor, inputPath);
  const ranges: Array<{ start: number; end: number; newText: string }> = [];
  for (const edit of edits) {
    if (edit.oldText.length === 0) {
      throw new Error("oldText must not be empty");
    }
    const count = countOccurrences(original, edit.oldText);
    if (count !== 1) {
      throw new Error(`oldText matched ${count} times`);
    }
    const start = original.indexOf(edit.oldText);
    ranges.push({ start, end: start + edit.oldText.length, newText: edit.newText });
  }
  ranges.sort((a, b) => b.start - a.start);
  for (let i = 0; i < ranges.length; i += 1) {
    const later = ranges[i]!;
    for (let j = i + 1; j < ranges.length; j += 1) {
      const earlier = ranges[j]!;
      if (earlier.end > later.start) {
        throw new Error("edits overlap");
      }
    }
  }
  let next = original;
  for (const range of ranges) {
    next = next.slice(0, range.start) + range.newText + next.slice(range.end);
  }
  await writeSandboxFile(executor, inputPath, next);
}

export function sliceSandboxLines(text: string, offset?: number, limit?: number): string {
  if (offset === undefined && limit === undefined) return text;
  const lines = text.split("\n");
  const start = offset !== undefined ? Math.max(0, Math.floor(offset) - 1) : 0;
  if (start >= lines.length) {
    throw new Error(`Offset ${offset} is beyond end of file (${lines.length} lines total)`);
  }
  const end = limit !== undefined ? start + Math.max(0, Math.floor(limit)) : lines.length;
  return lines.slice(start, end).join("\n");
}

export function formatSandboxBashResult(result: SandboxExecResult): string {
  const parts = [result.stdout];
  if (result.stderr.trim().length > 0) parts.push(result.stderr);
  parts.push(`Exit code: ${result.exitCode}`);
  return parts.join("\n");
}

export async function runSandboxBash(
  target: SandboxFileTarget | ToolExecutor,
  command: string,
  timeoutMs?: number,
): Promise<string> {
  const result = await executorFor(target).exec({
    command,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return formatSandboxBashResult(result);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
  return count;
}
