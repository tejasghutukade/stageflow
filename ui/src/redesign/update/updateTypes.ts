export type UpdateReleaseNote = {
  version: string;
  date: string | null;
  notes: string;
  url: string;
};

export type UpdateCapability =
  | { kind: "auto" }
  | { kind: "command"; reason: string; commands: Array<{ id: string; text: string; copyable?: boolean }> }
  | { kind: "notify"; reason: string };

export type UpdateApplyStep =
  | "preparing"
  | "draining"
  | "backing_up"
  | "handing_off"
  | "installing"
  | "verifying"
  | "restarting"
  | "health_check"
  | "rolling_back"
  | "succeeded"
  | "rolled_back"
  | "failed_manual"
  | "interrupted"
  | "cancelled"
  | "failed";

export type UpdateApplyState = {
  updateId: string;
  step: UpdateApplyStep;
  fromVersion: string;
  toVersion: string;
  installMethod: string;
  backupPath: string | null;
  startedAt: string;
  updatedAt: string;
  waitingOn?: { activeStages: number };
};

export type UpdateLastOutcome = {
  updateId: string;
  status:
    | "cancelled"
    | "failed"
    | "interrupted"
    | "succeeded"
    | "rolled_back"
    | "failed_manual";
  code: string | null;
  step: string;
  at: string;
  fromVersion?: string;
  toVersion?: string;
  backupPath?: string | null;
  recoveryInstructions?: string;
  failedAt?: {
    code: string;
    step: string;
    rollbackStep?: string;
  };
};

export type UpdateStatus = {
  current: string;
  latest: string | null;
  available: boolean;
  kind: "patch" | "minor" | "major" | null;
  skipped: boolean;
  installMethod: string;
  capability: UpdateCapability;
  nodeOk: boolean;
  enginesNode: string | null;
  nodeUnsupportedReason: string | null;
  releases: UpdateReleaseNote[];
  checkedAt: string | null;
  lastCheckError: string | null;
  checksEnabled: boolean;
  checksDisabledReason: string | null;
  apply: UpdateApplyState | null;
  lastOutcome: UpdateLastOutcome | null;
};

export type UpdatePreflightItem = {
  code: string;
  [key: string]: unknown;
};

export type UpdatePreflightResult = {
  version: string;
  ok: boolean;
  blockers: UpdatePreflightItem[];
  warnings: UpdatePreflightItem[];
  backup: {
    estimatedBytes: number;
    freeBytes: number;
    requiredBytes: number;
  };
};