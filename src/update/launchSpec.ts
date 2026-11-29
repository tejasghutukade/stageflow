export type UpdateLaunchMode = "attached" | "detached";

export type UpdateLaunchSpec = {
  argv: string[];
  cwd: string;
  mode: UpdateLaunchMode;
  hostUrl?: string;
};

export function captureProcessLaunchSpec(input?: {
  argv?: readonly string[];
  cwd?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
}): UpdateLaunchSpec {
  const stdinIsTTY = input?.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = input?.stdoutIsTTY ?? process.stdout.isTTY === true;
  return {
    argv: [...(input?.argv ?? process.argv)],
    cwd: input?.cwd ?? process.cwd(),
    mode: stdinIsTTY && stdoutIsTTY ? "attached" : "detached",
  };
}
