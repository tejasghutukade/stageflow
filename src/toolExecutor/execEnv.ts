import { delimiter, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ToolExecInput, ToolExecutor } from "./types.js";

/** The variables Pi's bash tool adds to a command for the session it belongs to. */
const PI_SESSION_VARS = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
] as const;

/** `env` replaces whatever environment the caller built from the Host; only Pi's session variables carry over. */
export function stageExecEnv(
  env: Record<string, string>,
  requested: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const pathKey = Object.keys(out).find((key) => key.toLowerCase() === "path");
  if (pathKey !== undefined) {
    const binDir = join(getAgentDir(), "bin");
    const entries = (out[pathKey] ?? "").split(delimiter).filter(Boolean);
    if (!entries.includes(binDir)) out[pathKey] = [binDir, ...entries].join(delimiter);
  }
  for (const name of PI_SESSION_VARS) {
    const value = requested?.[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** Every `exec` runs with the stage's curated environment, whatever the tool layer asks for. */
export function withExecEnv<T extends ToolExecutor>(
  executor: T,
  env: Record<string, string>,
): T {
  return {
    ...executor,
    exec: (input: ToolExecInput) =>
      executor.exec({ ...input, env: stageExecEnv(env, input.env) }),
  };
}
