import { SettingsManager } from "@earendil-works/pi-coding-agent";

export const PROVIDER_RETRY = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2_000,
  maxAgentDelayMs: 60_000,
  provider: { maxRetries: 0, maxRetryDelayMs: 60_000 },
} as const;

/**
 * Settings for every Pi session Stageflow starts. Auto-compaction is always on
 * and not configurable: a long session compacts at the threshold, and recovers
 * once from a provider context-overflow, instead of failing.
 *
 * Retries are Pi's auto-retry alone (the policy is in `providerProbe.ts`), so
 * the SDK-level retry inside one request stays off and every retry is counted.
 */
export function createPiSettingsManager(): SettingsManager {
  return SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { ...PROVIDER_RETRY, provider: { ...PROVIDER_RETRY.provider } },
  });
}
