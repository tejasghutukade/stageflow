import type { UpdateStatus } from "./updateTypes";

const base: UpdateStatus = {
  current: "0.9.0",
  latest: "0.10.0",
  available: true,
  kind: "minor",
  skipped: false,
  installMethod: "npm-global",
  capability: { kind: "auto" },
  nodeOk: true,
  enginesNode: ">=20",
  nodeUnsupportedReason: null,
  releases: [
    {
      version: "0.10.0",
      date: "2026-01-01T00:00:00Z",
      notes: "Fixed a bug",
      url: "https://github.com/tejasghutukade/stageflow/releases/tag/v0.10.0",
    },
  ],
  checkedAt: "2026-01-02T12:00:00.000Z",
  lastCheckError: null,
  checksEnabled: true,
  checksDisabledReason: null,
};

export const FIXTURE_AVAILABLE: UpdateStatus = { ...base };

export const FIXTURE_SKIPPED: UpdateStatus = { ...base, skipped: true };

export const FIXTURE_HIDDEN_UP_TO_DATE: UpdateStatus = {
  ...base,
  latest: "0.9.0",
  available: false,
  kind: null,
  releases: [],
};

export const FIXTURE_CHECKS_DISABLED: UpdateStatus = {
  ...base,
  checksEnabled: false,
  checksDisabledReason: "setting",
  available: false,
  latest: null,
  kind: null,
};

export const FIXTURE_CHECK_ERROR: UpdateStatus = {
  ...base,
  available: false,
  latest: null,
  kind: null,
  lastCheckError: "update_registry_timeout",
  releases: [],
};

export const FIXTURE_NODE_UNSUPPORTED: UpdateStatus = {
  ...base,
  nodeOk: false,
  enginesNode: ">=22",
  nodeUnsupportedReason: "node_engine_unsupported",
};

export const FIXTURE_SANITIZED_NOTES: UpdateStatus = {
  ...base,
  kind: "patch",
  releases: [
    {
      version: "0.9.1",
      date: null,
      notes: "alert(1) Fixed bold",
      url: "https://github.com/tejasghutukade/stageflow/releases/tag/v0.9.1",
    },
  ],
};