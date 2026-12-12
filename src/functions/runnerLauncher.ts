import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { LOCAL_OWNER } from "../owner/ownerScope.js";
import { createLocalToolExecutor } from "../toolExecutor/local.js";
import type { ToolExecutor, ToolProcess } from "../toolExecutor/types.js";

/** Starts the function runner (`runner.ts`) on an executor; `undefined` means a call with no run. */
export type FunctionRunnerLauncher = (executor: ToolExecutor | undefined) => Promise<ToolProcess>;

/** The runner cannot start where the call has to run: no `node`, or no runner bundle to copy in. */
export class FunctionRuntimeUnavailableError extends Error {
  readonly code = "runtime_unavailable";
}

const CONTAINER_RUNNER_DIR = "/tmp";

function localProgram(): { entry: string; execArgv: string[] } {
  const source = import.meta.url.split("?")[0]?.endsWith(".ts") === true;
  return {
    entry: fileURLToPath(new URL(source ? "./runnerMain.ts" : "./runnerMain.js", import.meta.url)),
    execArgv: source ? tsxExecArgv() : [],
  };
}

function tsxExecArgv(): string[] {
  try {
    const preflight = fileURLToPath(import.meta.resolve("tsx/preflight"));
    const loader = import.meta.resolve("tsx");
    return ["--require", preflight, "--import", loader];
  } catch {
    return [];
  }
}

/** Built by `scripts/bundle-function-runner.mjs` next to the compiled executor. */
export function defaultRunnerBundlePath(): string {
  return fileURLToPath(new URL("./runner.bundle.mjs", import.meta.url));
}

/**
 * On the Host, the runner starts from this install with `process.execPath`. In a container, the Host
 * copies the self-contained runner bundle to `/tmp` once and starts it with the image's `node`.
 */
export function createFunctionRunnerLauncher(
  options: { bundlePath?: string; localRoot?: string; containerDir?: string } = {},
): FunctionRunnerLauncher {
  const bundlePath = options.bundlePath ?? defaultRunnerBundlePath();
  const noRun = createLocalToolExecutor({
    workspace: { owner: LOCAL_OWNER, id: "functions", root: options.localRoot ?? tmpdir() },
  });
  let bundle: Promise<{ text: string; name: string }> | undefined;
  const readBundle = () => {
    bundle ??= noRun.readFile(bundlePath).then(
      (bytes) => {
        const text = bytes.toString("utf8");
        const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
        return { text, name: `stageflow-function-runner-${hash}.mjs` };
      },
      () => {
        bundle = undefined;
        throw new FunctionRuntimeUnavailableError(
          "the function runner bundle is missing; build Stageflow (npm run build)",
        );
      },
    );
    return bundle;
  };
  return async (executor) => {
    const target = executor ?? noRun;
    if (target.kind === "host") {
      const program = localProgram();
      return target.spawn({
        command: process.execPath,
        args: [...program.execArgv, program.entry],
        cwd: noRun.workspace.root,
        env: {},
      });
    }
    const { text, name } = await readBundle();
    const runner = `${options.containerDir ?? CONTAINER_RUNNER_DIR}/${name}`;
    try {
      await target.access(runner);
    } catch {
      // Write beside it and rename, so a call starting at the same time never reads half a file.
      const partial = `${runner}.${randomUUID()}`;
      await target.writeFile(partial, text);
      const moved = await target.exec({ command: `mv -f ${partial} ${runner}` });
      if (moved.exitCode !== 0) throw new Error(moved.stderr.trim() || "could not install the function runner");
    }
    return target.spawn({ command: "node", args: [runner] });
  };
}
