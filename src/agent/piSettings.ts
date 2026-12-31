import { SettingsManager } from "@earendil-works/pi-coding-agent";

/**
 * Settings for every Pi session Stageflow starts. Auto-compaction is always on
 * and not configurable: a long session compacts at the threshold, and recovers
 * once from a provider context-overflow, instead of failing.
 *
 * Prompt caches are kept warm only while a turn runs. Pi's default ("idle") also sends paid requests for up to
 * 30 minutes after a turn ends, and no usage event reaches Stageflow's cost totals for those.
 */
export function createPiSettingsManager(): SettingsManager {
  return SettingsManager.inMemory({ compaction: { enabled: true }, cacheWarming: "streaming" });
}
