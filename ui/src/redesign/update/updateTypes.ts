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
};