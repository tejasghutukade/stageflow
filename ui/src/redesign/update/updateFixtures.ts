import type { UpdateApplyState, UpdateLastOutcome, UpdatePreflightResult, UpdateStatus } from "./updateTypes";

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
  apply: null,
  lastOutcome: null,
};

function applyFixture(step: UpdateApplyState["step"], extra: Partial<UpdateApplyState> = {}): UpdateStatus {
  return {
    ...base,
    apply: {
      updateId: "upd-1",
      step,
      fromVersion: "0.9.0",
      toVersion: "0.10.0",
      installMethod: "npm-global",
      backupPath: step === "draining" || step === "preparing" ? null : "/data/updates/upd-1/backup",
      startedAt: "2026-01-02T12:00:00.000Z",
      updatedAt: "2026-01-02T12:01:00.000Z",
      ...extra,
    },
    lastOutcome: null,
  };
}

export const FIXTURE_APPLY_DRAINING: UpdateStatus = applyFixture("draining", {
  waitingOn: { activeStages: 2 },
});

export const FIXTURE_APPLY_BACKING_UP: UpdateStatus = applyFixture("backing_up");
export const FIXTURE_APPLY_INSTALLING: UpdateStatus = applyFixture("installing");
export const FIXTURE_APPLY_RESTARTING: UpdateStatus = applyFixture("restarting");
export const FIXTURE_APPLY_HEALTH: UpdateStatus = applyFixture("health_check");

export const FIXTURE_OUTCOME_CANCELLED: UpdateStatus = {
  ...base,
  apply: null,
  lastOutcome: {
    updateId: "upd-c",
    status: "cancelled",
    code: null,
    step: "draining",
    at: "2026-01-02T12:05:00.000Z",
  },
};

export const FIXTURE_OUTCOME_DRAIN_TIMEOUT: UpdateStatus = {
  ...base,
  apply: null,
  lastOutcome: {
    updateId: "upd-t",
    status: "cancelled",
    code: "update_drain_timeout",
    step: "draining",
    at: "2026-01-02T12:30:00.000Z",
  },
};

export const FIXTURE_OUTCOME_ROLLED_BACK: UpdateStatus = {
  ...base,
  apply: null,
  lastOutcome: {
    updateId: "upd-r",
    status: "rolled_back",
    code: "update_install_failed",
    step: "installing",
    at: "2026-01-02T13:00:00.000Z",
    fromVersion: "0.9.0",
    toVersion: "0.10.0",
    recoveryInstructions: "The update failed at installing (update_install_failed) and was rolled back to 0.9.0.",
  },
};

export const FIXTURE_OUTCOME_FAILED_MANUAL: UpdateStatus = {
  ...base,
  apply: null,
  lastOutcome: {
    updateId: "upd-fm",
    status: "failed_manual",
    code: "update_rollback_failed",
    step: "rolling_back",
    at: "2026-01-02T13:00:00.000Z",
    fromVersion: "0.9.0",
    recoveryInstructions: "Rollback failed after installing (update_install_failed). Run these commands:\nnpm install -g stageflow@0.9.0\nsf restore <backup>",
    failedAt: { code: "update_install_failed", step: "installing" },
  },
};

export const FIXTURE_OUTCOME_INTERRUPTED: UpdateStatus = {
  ...base,
  apply: null,
  lastOutcome: {
    updateId: "upd-i",
    status: "interrupted",
    code: "update_interrupted",
    step: "installing",
    at: "2026-01-02T13:00:00.000Z",
    fromVersion: "0.9.0",
    toVersion: "0.10.0",
    backupPath: "/data/updates/upd-i/backup",
    recoveryInstructions:
      "The install may be incomplete: run `npm install -g stageflow@0.10.0`, then run `sf restore /data/updates/upd-i/backup` if the Host will not start.",
  },
};

export const FIXTURE_PREFLIGHT_BLOCKERS: UpdatePreflightResult = {
  version: "0.10.0",
  ok: false,
  blockers: [
    { code: "update_eval_running" },
    { code: "update_disk_low", freeBytes: 1000, requiredBytes: 9_000_000, estimatedBytes: 4_000_000 },
  ],
  warnings: [{ code: "update_hitl_gates_waiting", count: 1 }],
  backup: { estimatedBytes: 4_000_000, freeBytes: 1000, requiredBytes: 9_000_000 },
};

export const FIXTURE_PREFLIGHT_WARNINGS: UpdatePreflightResult = {
  version: "0.10.0",
  ok: true,
  blockers: [],
  warnings: [
    { code: "update_hitl_gates_waiting", count: 2 },
    { code: "update_triggers_due_soon", count: 1, withinMs: 900_000 },
    { code: "update_inbound_active" },
  ],
  backup: {
    estimatedBytes: 50_000_000,
    freeBytes: 20_000_000_000,
    requiredBytes: 150_000_000,
  },
};

export function outcomeFixture(lastOutcome: UpdateLastOutcome): UpdateStatus {
  return { ...base, apply: null, lastOutcome };
}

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