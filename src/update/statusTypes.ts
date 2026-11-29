import type { ChecksDisabledReason, UpdateCheckErrorCode } from "./constants.js";
import type { UpdateApplyState, UpdateLastOutcome } from "./journal.js";
import type { InstallMethod, UpdateBlockReason, UpdateCapability } from "./types.js";

export type UpdateReleaseNote = {
  version: string;
  date: string | null;
  notes: string;
  url: string;
};

export type UpdateStatus = {
  current: string;
  latest: string | null;
  available: boolean;
  kind: "patch" | "minor" | "major" | null;
  skipped: boolean;
  installMethod: InstallMethod;
  capability: UpdateCapability;
  nodeOk: boolean;
  enginesNode: string | null;
  nodeUnsupportedReason: Extract<UpdateBlockReason, "node_engine_unsupported"> | null;
  releases: UpdateReleaseNote[];
  checkedAt: string | null;
  lastCheckError: UpdateCheckErrorCode | null;
  checksEnabled: boolean;
  checksDisabledReason: ChecksDisabledReason | null;
  apply: UpdateApplyState | null;
  lastOutcome: UpdateLastOutcome | null;
};