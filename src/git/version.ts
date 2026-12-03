import { runGit } from "./exec.js";
import { gitAwait } from "./gitEffect.js";

export function gitVersion(gitBin = "git"): Promise<string> {
  return gitAwait(() => gitVersionWork(gitBin));
}

async function gitVersionWork(gitBin = "git"): Promise<string> {
  const result = await runGit({
    gitBin,
    args: ["version"],
    timeoutMs: 5_000,
  });
  const match = result.stdout.match(/git version\s+(\S+)/i);
  return match?.[1] ?? result.stdout.trim();
}
