export type TriggerSchedule = {
  cron: string;
  timezone?: string;
};

export type TriggerEvent = {
  source: string;
  match?: Record<string, unknown>;
  config?: Record<string, unknown>;
};

export type TriggerFile = {
  id: string;
  pipeline: string;
  task?: string;
  /** Start every fire from this stored pipeline revision hash instead of the files. */
  revision?: string;
  /** Start every fire from the revision this channel points at when it fires. Not with `revision`. */
  channel?: string;
  kind: "manual" | "schedule" | "event";
  schedule?: TriggerSchedule;
  event?: TriggerEvent;
  enabled: boolean;
};
