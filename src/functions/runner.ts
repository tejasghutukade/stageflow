import {
  createHostBridge,
  errorText,
  isHostStackOverflow,
  runFunctionChild,
  type QuickJsLoader,
} from "./child.js";
import { isCapabilityResult } from "./protocol.js";

/**
 * The function runner's side of the stdio protocol: one JSON message per line. The first line on
 * stdin is the invoke request and later lines are capability results. Capability requests and the
 * final result go out on stdout. The runner exits after the result. A call already running when stdin
 * closes still ends at its deadline.
 */
export function serveFunctionRunner(loader?: QuickJsLoader): void {
  const write = (message: object): boolean => {
    try {
      return process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      return false;
    }
  };
  const finish = (message: object, code: number): void => {
    process.stdout.write(`${JSON.stringify(message)}\n`, () => process.exit(code));
  };
  const bridge = createHostBridge((message) => {
    write(message);
    return true;
  });
  let started = false;
  let buffered = "";
  const receive = (line: string): void => {
    if (line.trim().length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (isCapabilityResult(message)) {
      bridge.receive(message);
      return;
    }
    if (started) return;
    started = true;
    void runFunctionChild(message, bridge, loader)
      .then((response) => finish(response, 0))
      .catch((error: unknown) => {
        if (isHostStackOverflow(error)) {
          process.kill(process.pid, "SIGKILL");
          return;
        }
        finish(
          {
            type: "result",
            ok: false,
            code: "exception",
            message: errorText(error),
            logs: "",
            logsTruncated: false,
            disposed: false,
          },
          1,
        );
      });
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      receive(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  });
  process.stdin.once("end", () => {
    if (!started) process.exit(0);
  });
}
