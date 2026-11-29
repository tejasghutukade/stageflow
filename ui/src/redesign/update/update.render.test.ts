import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  FIXTURE_APPLY_BACKING_UP,
  FIXTURE_APPLY_DRAINING,
  FIXTURE_APPLY_INSTALLING,
  FIXTURE_APPLY_RESTARTING,
  FIXTURE_AVAILABLE,
  FIXTURE_CHECK_ERROR,
  FIXTURE_CHECKS_DISABLED,
  FIXTURE_DOCKER_COMMANDS,
  FIXTURE_HIDDEN_UP_TO_DATE,
  FIXTURE_NODE_UNSUPPORTED,
  FIXTURE_NPX_COMMANDS,
  FIXTURE_OUTCOME_CANCELLED,
  FIXTURE_OUTCOME_DRAIN_TIMEOUT,
  FIXTURE_OUTCOME_FAILED_MANUAL,
  FIXTURE_OUTCOME_INTERRUPTED,
  FIXTURE_OUTCOME_ROLLED_BACK,
  FIXTURE_PREFLIGHT_BLOCKERS,
  FIXTURE_PREFLIGHT_WARNINGS,
  FIXTURE_PREFIX_COMMANDS,
  FIXTURE_SANITIZED_NOTES,
  FIXTURE_SKIPPED,
} from "./updateFixtures";
import { showUpdateCancel, showUpdateRailItem } from "./updatePanelModel";
import { MINOR_UPDATE_WARNING } from "./updatePanelModel";
import { UpdateConfirmDialog } from "./UpdateConfirmDialog";
import { UpdatePanelBody } from "./UpdatePanel";
import { UpdateRailItem } from "./UpdateRailItem";

const noop = () => {};
const reload = async () => {};

const bodyDefaults = {
  checkBusy: false,
  checkNotice: "",
  onCheckNow: noop,
  onSkipToggle: noop,
  skipBusy: false,
  applyBusy: false,
  applyError: null,
  onStartUpdate: noop,
  onCancelApply: noop,
  cancelBusy: false,
};

describe("update UI render", () => {
  it("hides the rail item for skipped and disabled states", () => {
    expect(showUpdateRailItem(FIXTURE_HIDDEN_UP_TO_DATE)).toBe(false);
    expect(
      renderToStaticMarkup(
        createElement(UpdateRailItem, { status: FIXTURE_SKIPPED, onStatus: noop, onReload: reload }),
      ),
    ).toBe("");
    const available = renderToStaticMarkup(
      createElement(UpdateRailItem, { status: FIXTURE_AVAILABLE, onStatus: noop, onReload: reload }),
    );
    expect(available).toContain("Update available");
    expect(available).toContain("v0.10.0");
  });

  it("shows the rail while an update is in progress", () => {
    expect(showUpdateRailItem(FIXTURE_APPLY_DRAINING)).toBe(true);
    const html = renderToStaticMarkup(
      createElement(UpdateRailItem, { status: FIXTURE_APPLY_DRAINING, onStatus: noop, onReload: reload }),
    );
    expect(html).toContain("Updating");
    expect(html).toContain("Draining");
  });

  it("renders panel states from fixtures", () => {
    const available = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_AVAILABLE, ...bodyDefaults }),
    );
    expect(available).toContain("Minor update");
    expect(available).toContain(MINOR_UPDATE_WARNING);

    const disabled = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_CHECKS_DISABLED, ...bodyDefaults }),
    );
    expect(disabled).toContain("Update checks are off in Settings.");

    const nodeBad = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_NODE_UNSUPPORTED, ...bodyDefaults }),
    );
    expect(nodeBad).toContain("Node.js");
    expect(nodeBad).toMatch(/22/);

    const skipped = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_SKIPPED, ...bodyDefaults }),
    );
    expect(skipped).toContain("Unskip");

    const checkError = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_CHECK_ERROR, ...bodyDefaults }),
    );
    expect(checkError).toContain("Registry timed out");
  });

  it("renders apply progress steps", () => {
    for (const status of [
      FIXTURE_APPLY_DRAINING,
      FIXTURE_APPLY_BACKING_UP,
      FIXTURE_APPLY_INSTALLING,
      FIXTURE_APPLY_RESTARTING,
    ]) {
      const html = renderToStaticMarkup(
        createElement(UpdatePanelBody, { status, ...bodyDefaults }),
      );
      expect(html).toContain("update-apply-progress");
      expect(html).toContain("data-state=\"active\"");
    }
    const draining = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_APPLY_DRAINING, ...bodyDefaults }),
    );
    expect(draining).toContain("Waiting on 2 running stages");
    expect(draining).toContain("update-cancel");
  });

  it("shows cancel only while draining", () => {
    expect(showUpdateCancel(FIXTURE_APPLY_DRAINING.apply)).toBe(true);
    expect(showUpdateCancel(FIXTURE_APPLY_INSTALLING.apply)).toBe(false);
  });

  it("renders terminal outcomes", () => {
    for (const status of [
      FIXTURE_OUTCOME_CANCELLED,
      FIXTURE_OUTCOME_DRAIN_TIMEOUT,
      FIXTURE_OUTCOME_ROLLED_BACK,
      FIXTURE_OUTCOME_FAILED_MANUAL,
      FIXTURE_OUTCOME_INTERRUPTED,
    ]) {
      const html = renderToStaticMarkup(
        createElement(UpdatePanelBody, { status, ...bodyDefaults }),
      );
      expect(html).toContain("update-last-outcome");
    }
    const rolled = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_OUTCOME_ROLLED_BACK, ...bodyDefaults }),
    );
    expect(rolled).toContain("update_install_failed");
    const manual = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_OUTCOME_FAILED_MANUAL, ...bodyDefaults }),
    );
    expect(manual).toContain("manual recovery required");
  });

  it("renders confirmation preflight blockers and warnings", () => {
    const blockers = renderToStaticMarkup(
      createElement(UpdateConfirmDialog, {
        status: FIXTURE_AVAILABLE,
        preflight: FIXTURE_PREFLIGHT_BLOCKERS,
        preflightError: null,
        busy: false,
        onClose: noop,
        onConfirm: noop,
      }),
    );
    expect(blockers).toContain("Blockers");
    expect(blockers).toContain("Not enough free disk");
    expect(blockers).toContain('data-testid="update-confirm"');
    expect(blockers).toContain("disabled");

    const warnings = renderToStaticMarkup(
      createElement(UpdateConfirmDialog, {
        status: FIXTURE_AVAILABLE,
        preflight: FIXTURE_PREFLIGHT_WARNINGS,
        preflightError: null,
        busy: false,
        onClose: noop,
        onConfirm: noop,
      }),
    );
    expect(warnings).toContain("Warnings");
    expect(warnings).toContain('data-testid="update-confirm"');
    expect(warnings).not.toContain('data-testid="update-confirm" disabled=""');
    expect(warnings).toContain(MINOR_UPDATE_WARNING);
  });

  it("renders sanitized release notes as inert text", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_SANITIZED_NOTES, ...bodyDefaults }),
    );
    expect(html).toContain("alert(1) Fixed bold");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
  });

  it("renders command-only states with copy buttons for each install method", () => {
    for (const status of [FIXTURE_DOCKER_COMMANDS, FIXTURE_PREFIX_COMMANDS, FIXTURE_NPX_COMMANDS]) {
      const html = renderToStaticMarkup(
        createElement(UpdatePanelBody, {
          status,
          ...bodyDefaults,
          onBackupNow: status.installMethod === "docker" ? noop : undefined,
        }),
      );
      expect(html).toContain("update-command-list");
      expect(html).toContain("update-command-copy");
      if (status.installMethod === "docker") {
        expect(html).toContain("Back up now");
        expect(html).toContain("re-pulling");
      }
      if (status.capability.kind === "command") {
        const normalized = html.replace(/&amp;/g, "&");
        for (const command of status.capability.commands) {
          expect(normalized).toContain(command.text);
        }
      }
    }
  });

  it("disables the primary update control while an apply is in progress", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePanelBody, { status: FIXTURE_APPLY_DRAINING, ...bodyDefaults }),
    );
    expect(html).toContain("Update in progress");
    expect(html).toContain("disabled");
  });

  it("shows rate-limit copy without breaking layout", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_AVAILABLE,
        ...bodyDefaults,
        checkNotice: "Checked too recently — wait a minute and try again.",
      }),
    );
    expect(html).toContain("Checked too recently");
    expect(html).toContain("Check now");
  });
});