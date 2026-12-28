import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Attempt, Verdict } from "./verdict.js";

export type ScenarioResult = {
  id: string;
  title: string;
  tier: number;
  verdict: Verdict | "skipped";
  flaky?: boolean;
  reason?: string;
  attempts: Attempt[];
  durationMs: number;
  runIds: string[];
  costUsd?: number;
  tokens?: number;
  freeRequests?: number;
  evidence: string[];
};

export type ReportData = {
  startedAt: string;
  suite: string;
  commit: string;
  models: { rungs: string[]; skipped: Array<{ model: string; reason: string }> };
  spentUsd: number;
  /** Scenarios selected; more than `scenarios` means the run stopped early. */
  planned: number;
  scenarios: ScenarioResult[];
};

export class Writer {
  constructor(
    readonly dir: string,
    private readonly secrets: string[],
  ) {
    mkdirSync(dir, { recursive: true });
  }

  redact(text: string): string {
    return this.secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join("[redacted]"), text);
  }

  write(relative: string, content: unknown): string {
    const file = path.join(this.dir, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    writeFileSync(file, this.redact(text));
    return file;
  }
}

export function summaryLine(result: ScenarioResult): string {
  const flags = result.flaky ? " (flaky)" : "";
  const model = result.attempts.at(-1)?.model;
  const why = result.verdict === "pass" || !result.reason ? "" : ` — ${result.reason.split("\n")[0]!.slice(0, 240)}`;
  return `${result.verdict.toUpperCase().padEnd(12)} ${result.id}${flags}${model ? ` [${model}]` : ""}${why}`;
}

export function exitCodeFor(scenarios: ScenarioResult[]): number {
  if (scenarios.some((s) => s.verdict === "fail")) return 1;
  return scenarios.some((s) => s.verdict === "inconclusive" || s.verdict === "skipped") ? 3 : 0;
}

export function renderBrief(input: {
  standing: string;
  report: ReportData;
  host?: { url: string; container: string; tokenFile: string; teardown: string };
}): string {
  const { report, host } = input;
  const open = report.scenarios.filter((s) => s.verdict !== "pass" || s.flaky);
  const missing = report.planned - report.scenarios.length;
  return [
    "# End-to-end verification brief",
    "",
    `Commit ${report.commit}, suite \`${report.suite}\`, started ${report.startedAt}. Paid spend $${report.spentUsd.toFixed(4)}.`,
    "",
    "## Scripted results",
    "",
    "```",
    ...report.scenarios.map(summaryLine),
    "```",
    "",
    "## To triage",
    "",
    ...(missing > 0
      ? [`The run stopped early: ${missing} of ${report.planned} scenarios never ran. Treat them as unverified.`]
      : []),
    ...(open.length === 0
      ? missing > 0
        ? []
        : ["Nothing. Every scripted scenario passed."]
      : open.map(
          (s) =>
            `- \`${s.id}\` (${s.verdict}${s.flaky ? ", flaky" : ""}): ${s.reason?.split("\n")[0] ?? "passed after a model miss"}\n` +
            s.evidence.map((file) => `  - ${file}`).join("\n"),
        )),
    "",
    "## Running Host",
    "",
    ...(host
      ? [
          `- URL: ${host.url} (container \`${host.container}\`)`,
          `- API token: in \`${host.tokenFile}\`; send it as \`Authorization: Bearer <token>\`. The console asks for it once.`,
          `- CLI: \`docker exec ${host.container} sf …\``,
          `- When finished: \`${host.teardown}\``,
        ]
      : ["The Host was removed. Re-run with `--keep` to keep it for manual checks."]),
    "",
    input.standing,
  ].join("\n");
}
