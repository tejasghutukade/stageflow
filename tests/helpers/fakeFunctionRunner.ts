import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { FunctionRunnerLauncher } from "../../src/functions/runnerLauncher.js";
import type { ToolProcess, ToolProcessExit } from "../../src/toolExecutor/types.js";

/**
 * A function runner process for executor tests, speaking the stdio protocol. Each JSON line the Host
 * writes reaches `send`. `emit("message", m)` writes `m` as a line on stdout and `emit("exit", code,
 * signal)` ends the process once the Host has read everything before it.
 */
export type FakeFunctionRunner = EventEmitter &
  ToolProcess & {
    send: (message: unknown) => boolean;
    emitSuccess: () => void;
    killed: boolean;
  };

export function successMessage() {
  return {
    type: "result" as const,
    ok: true as const,
    value: { ok: true as const },
    logs: "",
    logsTruncated: false as const,
    disposed: true as const,
  };
}

export function fakeChild(pid?: number): FakeFunctionRunner {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveExit: (exit: ToolProcessExit) => void = () => {};
  const exited = new Promise<ToolProcessExit>((resolve) => {
    resolveExit = resolve;
  });
  const child = new EventEmitter() as FakeFunctionRunner;
  let buffered = "";
  const stdin = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      buffered += chunk.toString();
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
        if (line.length > 0) child.send(JSON.parse(line));
      }
      callback();
    },
  });
  Object.assign(child, {
    pid,
    stdin,
    stdout,
    stderr,
    killed: false,
    wait: () => exited,
    kill: () => {
      child.killed = true;
    },
    send: () => true,
    emitSuccess: () => {
      child.emit("message", successMessage());
      child.emit("exit", 0, null);
    },
  });
  child.on("message", (message: unknown) => {
    stdout.write(`${JSON.stringify(message)}\n`);
  });
  child.once("exit", (exitCode: number | null, signal: NodeJS.Signals | null) => {
    stdout.once("end", () => resolveExit({ exitCode, signal }));
    stdout.end();
    stderr.end();
  });
  return child;
}

export function launcher(start: () => ToolProcess): FunctionRunnerLauncher {
  return async () => start();
}
