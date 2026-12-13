import { PassThrough } from "node:stream";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ToolExecutor, ToolProcess } from "./types.js";

function refusal(reason: string): Error & { code: "denied" } {
  return Object.assign(new Error(reason), { code: "denied" as const });
}

function refusedProcess(reason: string): ToolProcess {
  const ended = () => {
    const stream = new PassThrough();
    stream.end();
    return stream;
  };
  return {
    pid: undefined,
    stdin: ended(),
    stdout: ended(),
    stderr: ended(),
    wait: () => Promise.resolve({ exitCode: null, signal: null, error: refusal(reason) }),
    kill: () => undefined,
  };
}

/**
 * An executor that refuses every call: nothing runs, nothing is read or written. For sessions with no file or shell
 * tools (the operator agent, Workshop and Guide), so a built-in tool added to one later fails instead of reaching the
 * Host.
 */
export function createRefusingToolExecutor(input: {
  owner: OwnerScope;
  id: string;
  root: string;
  reason: string;
}): ToolExecutor {
  const reject = () => Promise.reject(refusal(input.reason));
  return {
    kind: "host",
    workspace: { owner: input.owner, id: input.id, root: input.root },
    exec: reject,
    spawn: () => refusedProcess(input.reason),
    readFile: reject,
    writeFile: reject,
    mkdir: reject,
    access: reject,
  };
}
