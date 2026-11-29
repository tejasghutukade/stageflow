import type { LivezBody } from "./updateApi";
import type { UpdateStatus } from "./updateTypes";

export type UpdateReconnectPoller = () => Promise<LivezBody | null>;

export type UpdateReconnectWatcherOptions = {
  poller: UpdateReconnectPoller;
  reload: () => void;
  getStatus: () => UpdateStatus | null;
  currentUiVersion: string;
  targetVersion: string;
  pollMs?: number;
};

export type UpdateReconnectHandle = {
  stop: () => void;
};

export function shouldWatchReconnect(status: UpdateStatus | null): boolean {
  if (!status?.apply) return false;
  const step = status.apply.step;
  return step === "restarting" || step === "health_check" || step === "handing_off";
}

export function createUpdateReconnectWatcher(options: UpdateReconnectWatcherOptions): UpdateReconnectHandle {
  const pollMs = options.pollMs ?? 1_000;
  let stopped = false;
  let reloaded = false;
  let sawDown = false;
  const baselineVersion = options.currentUiVersion;
  const targetVersion = options.targetVersion;

  const tick = async () => {
    if (stopped || reloaded) return;
    const live = await options.poller();
    if (stopped) return;
    if (live === null) {
      sawDown = true;
      return;
    }
    if (live.version === targetVersion && live.version !== baselineVersion) {
      reloaded = true;
      options.reload();
      return;
    }
    if (sawDown && live.version === baselineVersion) {
      const outcome = options.getStatus()?.lastOutcome;
      if (outcome?.status === "rolled_back") return;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, pollMs);
  timer.unref?.();
  void tick();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export const POST_RELOAD_SUCCESS_KEY = "stageflow-update-success-version";