import { readFile } from "node:fs/promises";
import { Effect, Result } from "effect";
import { parse as parseYaml } from "yaml";
import type { TriggerEvent, TriggerFile, TriggerSchedule } from "../types/trigger.js";
import { runEffect } from "../effect/runEffect.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";
import { yamlParsePosition } from "./yamlParsePosition.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSchedule(raw: unknown): TriggerSchedule | undefined {
  if (!isPlainObject(raw) || typeof raw.cron !== "string") return undefined;
  return {
    cron: raw.cron,
    ...(typeof raw.timezone === "string" ? { timezone: raw.timezone } : {}),
  };
}

function parseEvent(raw: unknown): TriggerEvent | undefined {
  if (!isPlainObject(raw) || typeof raw.source !== "string") return undefined;
  return {
    source: raw.source,
    ...(isPlainObject(raw.match) ? { match: raw.match } : {}),
    ...(isPlainObject(raw.config) ? { config: raw.config } : {}),
  };
}

export function coerceTriggerFile(raw: unknown): TriggerFile | undefined {
  const record = raw as Record<string, unknown> | null | undefined;
  if (
    typeof record?.id !== "string" ||
    typeof record?.pipeline !== "string" ||
    typeof record?.enabled !== "boolean"
  ) {
    return undefined;
  }
  if (record.task !== undefined && typeof record.task !== "string") {
    return undefined;
  }
  if (record.revision !== undefined && typeof record.revision !== "string") return undefined;
  if (record.channel !== undefined && typeof record.channel !== "string") return undefined;
  if (record.kind !== "manual" && record.kind !== "schedule" && record.kind !== "event") {
    return undefined;
  }

  let schedule: TriggerSchedule | undefined;
  if (record.schedule !== undefined) {
    schedule = parseSchedule(record.schedule);
    if (schedule === undefined) return undefined;
  }

  let event: TriggerEvent | undefined;
  if (record.event !== undefined) {
    event = parseEvent(record.event);
    if (event === undefined) return undefined;
  }

  return {
    id: record.id,
    pipeline: record.pipeline,
    kind: record.kind,
    enabled: record.enabled,
    ...(typeof record.task === "string" ? { task: record.task } : {}),
    ...(typeof record.revision === "string" ? { revision: record.revision } : {}),
    ...(typeof record.channel === "string" ? { channel: record.channel } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
    ...(event !== undefined ? { event } : {}),
  };
}

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function parseTriggerFileEffect(
  raw: unknown,
  source = "trigger",
): Effect.Effect<TriggerFile, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const record = raw as Record<string, unknown> | null | undefined;
    const trigger = coerceTriggerFile(raw);
    if (trigger === undefined) {
      return yield* Effect.fail([
        {
          code: "trigger.invalid_shape",
          message: `Invalid ${source}: id, pipeline, kind, and enabled are required`,
          category: "trigger",
          triggerId: typeof record?.id === "string" ? record.id : undefined,
        },
      ] satisfies readonly LoadIssue[]);
    }
    if (trigger.revision !== undefined && trigger.channel !== undefined) {
      return yield* Effect.fail([
        {
          code: "trigger.revision_conflict",
          message: `Invalid ${source}: set revision or channel, not both`,
          category: "trigger",
          triggerId: trigger.id,
        },
      ] satisfies readonly LoadIssue[]);
    }
    return yield* Effect.succeed(trigger);
  });
}

export function parseTriggerFile(raw: unknown, source = "trigger"): LoadOutcome<TriggerFile> {
  return toLoadOutcome(parseTriggerFileEffect(raw, source));
}

function loadTriggerFromYamlOutcomeEffect(
  yamlText: string,
  source = "trigger yaml",
): Effect.Effect<TriggerFile, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: () => parseYaml(yamlText),
      catch: (err): readonly LoadIssue[] => [
        {
          code: "trigger.load_error",
          message: err instanceof Error ? err.message : String(err),
          category: "trigger",
          ...yamlParsePosition(err),
        },
      ],
    });
    return yield* parseTriggerFileEffect(raw, source);
  });
}

export function loadTriggerFromYamlOutcome(
  yamlText: string,
  source = "trigger yaml",
): LoadOutcome<TriggerFile> {
  return toLoadOutcome(loadTriggerFromYamlOutcomeEffect(yamlText, source));
}

function loadTriggerOutcomeEffect(
  filePath: string,
): Effect.Effect<LoadOutcome<TriggerFile>, never, never> {
  return Effect.gen(function* () {
    const readResult = yield* Effect.result(
      Effect.tryPromise({
        try: () => readFile(filePath, "utf8"),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }),
    );
    if (Result.isFailure(readResult)) {
      const message =
        readResult.failure instanceof Error ? readResult.failure.message : String(readResult.failure);
      return loadFailure([
        {
          code: "trigger.load_error",
          message,
          category: "trigger",
        },
      ]);
    }
    return loadTriggerFromYamlOutcome(readResult.success, `trigger file ${filePath}`);
  });
}

export async function loadTriggerOutcome(filePath: string): Promise<LoadOutcome<TriggerFile>> {
  return runEffect(loadTriggerOutcomeEffect(filePath));
}

export function loadTriggerFromYaml(
  yamlText: string,
  source = "trigger yaml",
): TriggerFile {
  const outcome = loadTriggerFromYamlOutcome(yamlText, source);
  if (!outcome.ok) throw new Error(outcome.issues[0].message);
  return outcome.value;
}

export async function loadTrigger(filePath: string): Promise<TriggerFile> {
  const outcome = await loadTriggerOutcome(filePath);
  if (!outcome.ok) throw new Error(outcome.issues[0].message);
  return outcome.value;
}