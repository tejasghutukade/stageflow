export type UpdatePreflightItem = {
  code: string;
  [key: string]: unknown;
};

export type UpdatePreflightBackup = {
  estimatedBytes: number;
  freeBytes: number;
  requiredBytes: number;
};

export type UpdatePreflightResult = {
  version: string;
  ok: boolean;
  blockers: UpdatePreflightItem[];
  warnings: UpdatePreflightItem[];
  backup: UpdatePreflightBackup;
};

export type UpdatePreflightOutcome =
  | { status: 200; body: UpdatePreflightResult }
  | { status: 409; code: "update_version_mismatch" };