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

export const FIXTURE_DOCKER_COMMANDS: UpdateStatus = {
  ...base,
  installMethod: "docker",
  kind: "patch",
  latest: "0.70.1",
  current: "0.70.0",
  capability: {
    kind: "command",
    reason: "docker",
    commands: [
      {
        id: "docker_pull",
        text: "docker pull ghcr.io/tejasghutukade/stageflow:0.70.1",
      },
      { id: "docker_compose", text: "docker compose pull && docker compose up -d" },
      {
        id: "docker_minor_tag_note",
        text: "If you run the :0.70 minor tag, re-pulling that tag is enough for this patch update.",
        copyable: false,
      },
    ],
  },
};

export const FIXTURE_PREFIX_COMMANDS: UpdateStatus = {
  ...base,
  installMethod: "npm-global",
  capability: {
    kind: "command",
    reason: "prefix_not_writable",
    commands: [
      { id: "npm_global", text: "npm install -g stageflow@0.10.0" },
      {
        id: "prefix_privilege_note",
        text:
          "Your npm global prefix is not writable by this user. You may need your own privilege tool (for example sudo) to run the install command. Stageflow never runs sudo for you.",
        copyable: false,
      },
    ],
  },
};

export const FIXTURE_NPX_COMMANDS: UpdateStatus = {
  ...base,
  installMethod: "npx",
  capability: {
    kind: "command",
    reason: "not_global_install",
    commands: [{ id: "npx", text: "npx stageflow@0.10.0 ui" }],
  },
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