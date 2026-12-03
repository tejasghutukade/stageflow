import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { ChannelError, type ChannelErrorCode } from "../channels/errors.js";
import { ChannelRegistry } from "../channels/registry.js";
import { channelErrorReason } from "../channels/errorInfo.js";
import { channelTarget } from "../channels/stageChannels.js";
import type { AnyChannelProvider, ConnectionHealth } from "../channels/types.js";
import type { LoadedPipeline } from "../types/pipeline.js";
import type { PreflightItem } from "./pipelinePreflight.js";
import { LOCAL_OWNER } from "../owner/ownerScope.js";

export type ChannelCheckOptions = {
  projectRoot: string;
  hostEnv?: NodeJS.ProcessEnv;
  providers?: readonly AnyChannelProvider[];
  /** Waits between attempts. Each entry allows one more retry. */
  retryDelaysMs?: readonly number[];
  attemptTimeoutMs?: number;
};

export const DEFAULT_CHANNEL_RETRY_DELAYS_MS = [500, 1500] as const;
export const DEFAULT_CHANNEL_ATTEMPT_TIMEOUT_MS = 8000;

function failed(code: ChannelErrorCode, retryable: boolean): ConnectionHealth {
  return { state: "failed", checkedAt: new Date().toISOString(), error: { code, retryable } };
}

function attemptEffect(
  run: (signal: AbortSignal) => Promise<ConnectionHealth>,
  timeoutMs: number,
): Effect.Effect<ConnectionHealth, Error> {
  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<ConnectionHealth>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(failed("CHANNEL_TIMEOUT", true));
        }, timeoutMs);
      });
      try {
        return await Promise.race([run(controller.signal), timeout]);
      } catch (error) {
        return error instanceof ChannelError
          ? failed(error.code, error.retryable)
          : failed("CHANNEL_CONNECTION_FAILED", false);
      } finally {
        clearTimeout(timer);
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.catch(() => Effect.succeed(failed("CHANNEL_CONNECTION_FAILED", false))),
  );
}

/**
 * Retries only failures the provider marked transient. Authentication, configuration,
 * permission and target problems return at once so a bad setup is never slowed or hidden.
 */
function withRetryEffect(
  run: (signal: AbortSignal) => Promise<ConnectionHealth>,
  options: { delays: readonly number[]; timeoutMs: number },
): Effect.Effect<ConnectionHealth, Error> {
  return Effect.gen(function* () {
    let result = yield* attemptEffect(run, options.timeoutMs);
    for (const delay of options.delays) {
      if (result.state === "ok" || result.error?.retryable !== true) break;
      yield* Effect.tryPromise({
        try: () => new Promise<void>((resolve) => setTimeout(resolve, delay)),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      result = yield* attemptEffect(run, options.timeoutMs);
    }
    return result;
  });
}

function item(connection: string, health: ConnectionHealth): PreflightItem {
  if (health.state === "ok") return { kind: "channel", status: "ok", connection };
  const code = health.error?.code ?? "CHANNEL_CONNECTION_FAILED";
  return {
    kind: "channel", status: "channel_check_failed", connection, channelCode: code,
    retryable: health.error?.retryable ?? false, message: `connection "${connection}": ${code}`,
  };
}

export function checkStageChannelsEffect(
  loaded: LoadedPipeline,
  options: ChannelCheckOptions,
): Effect.Effect<PreflightItem[], Error> {
  return Effect.gen(function* () {
    const targetsByConnection = new Map<string, Map<string, unknown>>();
    for (const stage of loaded.stages) {
      for (const channel of stage.channels ?? []) {
        const targets = targetsByConnection.get(channel.connection) ?? new Map<string, unknown>();
        targets.set(JSON.stringify(channelTarget(channel)), channelTarget(channel));
        targetsByConnection.set(channel.connection, targets);
      }
    }
    if (targetsByConnection.size === 0) return [];

    let registry: ChannelRegistry;
    try {
      registry = new ChannelRegistry({ cwd: options.projectRoot, owner: LOCAL_OWNER, env: options.hostEnv, providers: options.providers });
    } catch (error) {
      const code = error instanceof ChannelError ? error.code : "CHANNEL_INVALID_INPUT";
      return [...targetsByConnection.keys()].map((connection) => item(connection, failed(code, false)));
    }

    const retry = {
      delays: options.retryDelaysMs ?? DEFAULT_CHANNEL_RETRY_DELAYS_MS,
      timeoutMs: options.attemptTimeoutMs ?? DEFAULT_CHANNEL_ATTEMPT_TIMEOUT_MS,
    };
    const entries = [...targetsByConnection];
    return yield* Effect.forEach(
      entries,
      ([id, targets]) =>
        Effect.gen(function* () {
          let resolved;
          let provider: AnyChannelProvider;
          try {
            provider = registry.providerFor(id);
            resolved = registry.resolve(id);
          } catch (error) {
            return item(id, error instanceof ChannelError ? failed(error.code, false) : failed("CHANNEL_CONNECTION_FAILED", false));
          }
          const health = yield* withRetryEffect((signal) => provider.check(resolved, signal), retry);
          if (health.state !== "ok" || !provider.checkTargets) {
            return item(id, health);
          }
          const validated = [...targets.values()].map((target) => provider.validateTarget(target));
          if (validated.some((result) => !result.ok)) {
            return item(id, failed("CHANNEL_TARGET_INVALID", false));
          }
          const values = validated.flatMap((result) => (result.ok ? [result.value] : []));
          return item(
            id,
            yield* withRetryEffect((signal) => provider.checkTargets!(resolved, values, signal), retry),
          );
        }),
      { concurrency: entries.length || 1 },
    );
  });
}

/** Live check of every connection a pipeline's stages declare. Never sends a message. */
export async function checkStageChannels(loaded: LoadedPipeline, options: ChannelCheckOptions): Promise<PreflightItem[]> {
  return runEffect(checkStageChannelsEffect(loaded, options));
}

/** One line naming each failed connection and why. Codes and plain reasons only, never a secret. */
export function channelFailureSummary(checks: readonly PreflightItem[]): string | undefined {
  const failed = checks.filter(check => check.kind === "channel" && check.status === "channel_check_failed");
  if (failed.length === 0) return undefined;
  return failed
    .map(check => {
      const code = check.channelCode ?? "CHANNEL_CONNECTION_FAILED";
      return `${check.connection}: ${channelErrorReason(code)} (${code})`;
    })
    .join("; ");
}
