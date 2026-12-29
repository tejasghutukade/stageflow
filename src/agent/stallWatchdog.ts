export const DEFAULT_STALL_SECONDS = 180;
export const STAGEFLOW_STAGE_STALL_SECONDS = "STAGEFLOW_STAGE_STALL_SECONDS";
export const STAGEFLOW_AGENT_STALL_SECONDS = "STAGEFLOW_AGENT_STALL_SECONDS";

export type StallWatchdog = {
  touch(): void;
  hold(): () => void;
  dispose(): void;
  readonly stalled: boolean;
};

export function stallTimeoutMsFromSeconds(raw: string | undefined, defaultSeconds = DEFAULT_STALL_SECONDS): number {
  const seconds = Number(raw ?? defaultSeconds);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : defaultSeconds * 1000;
}

export function resolveAgentStallTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return stallTimeoutMsFromSeconds(env[STAGEFLOW_AGENT_STALL_SECONDS]);
}

export function parseStageStallSeconds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^(0|[1-9]\d*)$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

export function resolveStageStallTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[STAGEFLOW_STAGE_STALL_SECONDS];
  if (raw === undefined) return DEFAULT_STALL_SECONDS * 1000;
  const seconds = parseStageStallSeconds(raw);
  if (seconds === undefined) {
    throw new Error(`Invalid value for ${STAGEFLOW_STAGE_STALL_SECONDS}: ${JSON.stringify(raw)}`);
  }
  return seconds * 1000;
}

export function createStallWatchdog(options: { ms: number; onStall: () => void }): StallWatchdog {
  const stallMs = options.ms;
  let holds = 0;
  let stalled = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (disposed || holds > 0 || stallMs <= 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || holds > 0) return;
      stalled = true;
      options.onStall();
    }, stallMs);
  };

  arm();

  return {
    touch() {
      if (!stalled) arm();
    },
    hold() {
      holds += 1;
      arm();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        arm();
      };
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    get stalled() {
      return stalled;
    },
  };
}
