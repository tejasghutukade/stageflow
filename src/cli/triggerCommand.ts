import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { completeCliRun } from "./runCommand.js";
import { reportCliRun, writeQueuedAdmissionLine, type CliRunReportIo } from "./runOutput.js";
import { formatUtcStamp } from "./runShow.js";
import {
  ensureGlobalService,
  hostBaseUrl,
  type EnsureGlobalServiceResult,
} from "../server/ensureGlobalService.js";
import {
  httpFireTrigger,
  httpGetTrigger,
  httpListTriggers,
} from "./hostClient.js";

export const TRIGGER_USAGE = `Usage:
  sf trigger list [--json]
  sf trigger show <id> [--json]
  sf trigger fire <id> [--task-inline '<json>'] [--json]`;

export type TriggerCommandIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIo: TriggerCommandIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

function triggerCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

type TriggerView = {
  id: string;
  kind: "manual" | "schedule" | "event";
  enabled: boolean;
  pipeline: string;
  task?: string;
  schedule?: { cron: string; timezone?: string };
  event?: { source: string };
  last_fired_at?: string;
  last_run_id?: string;
  next_run_at?: string;
};

function triggerField(label: string, value: string): string {
  return `${label.padEnd(10)}${value}`;
}

export function formatTriggerListLine(trigger: TriggerView): string {
  const state = trigger.enabled ? "enabled" : "disabled";
  const last = trigger.last_run_id ? `  last ${trigger.last_run_id}` : "";
  return `${trigger.id}  ${trigger.kind.padEnd(8)}  ${state.padEnd(8)}  ${trigger.pipeline}${last}`;
}

export function formatTriggerShow(trigger: TriggerView): string {
  const lines = [
    `${trigger.id}  ${trigger.kind}  ${trigger.enabled ? "enabled" : "disabled"}`,
    "",
    triggerField("pipeline", trigger.pipeline),
  ];
  if (trigger.task) lines.push(triggerField("task", trigger.task));
  if (trigger.schedule) {
    const zone = trigger.schedule.timezone ? ` ${trigger.schedule.timezone}` : "";
    lines.push(triggerField("schedule", `${trigger.schedule.cron}${zone}`));
  }
  if (trigger.event) lines.push(triggerField("event", trigger.event.source));
  if (trigger.last_fired_at) {
    lines.push(triggerField("fired", formatUtcStamp(trigger.last_fired_at, true)));
  }
  if (trigger.last_run_id) lines.push(triggerField("last run", trigger.last_run_id));
  if (trigger.next_run_at) {
    lines.push(triggerField("next", formatUtcStamp(trigger.next_run_at, true)));
  }
  return lines.join("\n");
}

type ParsedTriggerArgs = {
  help: boolean;
  json: boolean;
  subcommand?: string;
  id?: string;
  taskInline?: string;
};

function parseTriggerArgs(args: string[]): ParsedTriggerArgs {
  if (args.length === 0) {
    return { help: false, json: false };
  }
  if (args[0] === "--help" || args[0] === "-h") {
    return { help: true, json: false };
  }

  const subcommand = args[0];
  let help = false;
  let json = false;
  let id: string | undefined;
  let taskInline: string | undefined;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--task-inline") {
      const value = args[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value for --task-inline");
      }
      taskInline = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (id === undefined) {
      id = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return { help, json, subcommand, id, taskInline };
}

function parseJsonFlag(raw: string, flagName: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${flagName} must be valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${flagName} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function printJson(io: TriggerCommandIo, payload: unknown): void {
  io.log(JSON.stringify(payload, null, 2));
}

function usageError(io: TriggerCommandIo, message?: string): number {
  if (message !== undefined) io.error(message);
  io.error(TRIGGER_USAGE);
  return 1;
}

export async function runTriggerCommand(
  args: string[],
  options: {
    cwd?: string;
    io?: Partial<TriggerCommandIo>;
    hostBaseUrl?: string;
    ensureService?: () => Promise<EnsureGlobalServiceResult>;
  } = {},
): Promise<number> {
  const out: TriggerCommandIo = { ...defaultIo, ...options.io };
  const base = options.hostBaseUrl ?? hostBaseUrl();
  const ensureService = options.ensureService ?? (() => ensureGlobalService());

  let parsed: ParsedTriggerArgs;
  try {
    parsed = parseTriggerArgs(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return usageError(out, message);
  }

  if (parsed.help) {
    out.error(TRIGGER_USAGE);
    return 0;
  }

  if (!parsed.subcommand) {
    return usageError(out);
  }

  if (
    parsed.subcommand !== "list" &&
    parsed.subcommand !== "show" &&
    parsed.subcommand !== "fire"
  ) {
    return usageError(out, `Unknown trigger subcommand: ${parsed.subcommand}`);
  }

  const ensured = await triggerCall(() => ensureService());
  if (!ensured.ok) {
    if (parsed.json) {
      printJson(out, { error: ensured.message, reason: ensured.reason });
    } else {
      out.error(ensured.message);
    }
    return 1;
  }

  const mutatingIo: CliRunReportIo = out;

  switch (parsed.subcommand) {
    case "list": {
      const result = await triggerCall(() => httpListTriggers(base));
      if (!result.ok) {
        const payload: Record<string, unknown> = { error: result.reason };
        if (result.status !== undefined) payload.status = result.status;
        if (parsed.json) {
          printJson(out, payload);
        } else {
          out.error(result.reason);
        }
        return 1;
      }
      if (parsed.json) {
        printJson(out, { triggers: result.triggers });
      } else if (result.triggers.length === 0) {
        out.log("No triggers.");
      } else {
        for (const trigger of result.triggers) out.log(formatTriggerListLine(trigger));
      }
      return 0;
    }

    case "show": {
      if (!parsed.id) {
        return usageError(out, "Missing <id>");
      }
      const triggerId = parsed.id;
      const result = await triggerCall(() => httpGetTrigger(base, triggerId));
      if (!result.ok) {
        const payload: Record<string, unknown> = { error: result.reason };
        if (result.status !== undefined) payload.status = result.status;
        if (parsed.json) {
          printJson(out, payload);
        } else {
          out.error(result.reason);
        }
        return 1;
      }
      if (parsed.json) {
        printJson(out, result.trigger);
      } else {
        out.log(formatTriggerShow(result.trigger));
      }
      return 0;
    }

    case "fire": {
      if (!parsed.id) {
        return usageError(out, "Missing <id>");
      }
      const fireTriggerId = parsed.id;
      let task: Record<string, unknown> | undefined;
      if (parsed.taskInline !== undefined) {
        try {
          task = parseJsonFlag(parsed.taskInline, "--task-inline");
        } catch (err) {
          out.error(err instanceof Error ? err.message : String(err));
          return 1;
        }
      }
      const started = await triggerCall(() => httpFireTrigger(base, fireTriggerId, task));
      if (!started.ok) {
        return reportCliRun(
          { kind: "start-failure", started },
          { json: parsed.json, io: mutatingIo },
        );
      }
      writeQueuedAdmissionLine(started, mutatingIo);
      return triggerCall(() =>
        completeCliRun(started, mutatingIo, { json: parsed.json }),
      );
    }

    default:
      return usageError(
        out,
        `Unknown trigger subcommand: ${parsed.subcommand}`,
      );
  }
}
