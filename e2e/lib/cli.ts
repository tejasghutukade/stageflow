import { parseArgs } from "node:util";
import type { Scenario } from "./scenario.js";

export const SUITES = { boot: 0, smoke: 1, core: 2, full: 3 } as const;

export const USAGE = `Usage: npm run e2e -- [options]

Builds the image from this checkout, runs end-to-end scenarios against it with real models
through OpenRouter, and writes a report and an agent brief under .scratch/e2e/.

  --suite boot|smoke|core|full  boot: no model calls. smoke: + one model check per candidate.
                                core: + pipelines and memory. full (default): + Host features.
  --only a,b                    Run these scenarios (see --list).
  --list                        Print the scenarios and exit.
  --no-build                    Reuse the stageflow:e2e image.
  --keep                        Leave the Host running (always kept when something fails).
  --max-cost-usd N              Paid-model budget for the run (default 0.5; 0 means free only).
  --env-file PATH               Read OPENROUTER_API_KEY from this file.

Exit codes: 0 all passed, 1 a failure, 2 setup error, 3 something was inconclusive.`;

export class UsageError extends Error {}

export type Options = {
  suite: keyof typeof SUITES;
  only: string[];
  list: boolean;
  build: boolean;
  keep: boolean;
  maxCostUsd: number;
  envFile?: string;
  help: boolean;
};

export function parseOptions(argv: string[]): Options {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        suite: { type: "string", default: "full" },
        only: { type: "string" },
        list: { type: "boolean", default: false },
        "no-build": { type: "boolean", default: false },
        keep: { type: "boolean", default: false },
        "max-cost-usd": { type: "string", default: "0.5" },
        "env-file": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const suite = values.suite as keyof typeof SUITES;
  if (!Object.hasOwn(SUITES, suite)) throw new UsageError(`Unknown suite: ${values.suite}`);
  const maxCostUsd = Number(values["max-cost-usd"]);
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new UsageError("--max-cost-usd must be 0 or more");
  return {
    suite,
    only: values.only?.split(",").filter(Boolean) ?? [],
    list: values.list,
    build: !values["no-build"],
    keep: values.keep,
    maxCostUsd,
    ...(values["env-file"] ? { envFile: values["env-file"] } : {}),
    help: values.help,
  };
}

/** The canary comes with any selection that needs a model, because it picks the models. */
export function selectScenarios(all: Scenario[], options: Pick<Options, "suite" | "only">): Scenario[] {
  if (options.only.length === 0) return all.filter((s) => s.tier <= SUITES[options.suite]);
  const unknown = options.only.filter((id) => !all.some((s) => s.id === id));
  if (unknown.length > 0) throw new UsageError(`Unknown scenario: ${unknown.join(", ")}`);
  const picked = all.filter((s) => options.only.includes(s.id));
  const needsModel = picked.some((s) => s.tier > 0);
  return all.filter((s) => picked.includes(s) || (needsModel && s.id === "canary"));
}

export function readKey(env: NodeJS.ProcessEnv): string {
  const key = env.OPENROUTER_API_KEY || env.STAGEFLOW_PROVIDER_OPENROUTER_API_KEY;
  if (!key) {
    throw new UsageError(
      "No OpenRouter key. Set OPENROUTER_API_KEY or STAGEFLOW_PROVIDER_OPENROUTER_API_KEY, or pass --env-file.",
    );
  }
  return key;
}
