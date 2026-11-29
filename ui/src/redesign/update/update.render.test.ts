import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  FIXTURE_AVAILABLE,
  FIXTURE_CHECK_ERROR,
  FIXTURE_CHECKS_DISABLED,
  FIXTURE_HIDDEN_UP_TO_DATE,
  FIXTURE_NODE_UNSUPPORTED,
  FIXTURE_SANITIZED_NOTES,
  FIXTURE_SKIPPED,
} from "./updateFixtures";
import { showUpdateRailItem } from "./updatePanelModel";
import { MINOR_UPDATE_WARNING } from "./updatePanelModel";
import { UpdatePanelBody } from "./UpdatePanel";
import { UpdateRailItem } from "./UpdateRailItem";

const noop = () => {};

describe("update UI render", () => {
  it("hides the rail item for skipped and disabled states", () => {
    expect(showUpdateRailItem(FIXTURE_HIDDEN_UP_TO_DATE)).toBe(false);
    expect(renderToStaticMarkup(createElement(UpdateRailItem, { status: FIXTURE_SKIPPED, onStatus: noop }))).toBe(
      "",
    );
    const available = renderToStaticMarkup(
      createElement(UpdateRailItem, { status: FIXTURE_AVAILABLE, onStatus: noop }),
    );
    expect(available).toContain("Update available");
    expect(available).toContain("v0.10.0");
  });

  it("renders panel states from fixtures", () => {
    const available = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_AVAILABLE,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(available).toContain("Minor update");
    expect(available).toContain(MINOR_UPDATE_WARNING);

    const disabled = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_CHECKS_DISABLED,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(disabled).toContain("Update checks are off in Settings.");

    const nodeBad = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_NODE_UNSUPPORTED,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(nodeBad).toContain("Node.js");
    expect(nodeBad).toMatch(/22/);

    const skipped = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_SKIPPED,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(skipped).toContain("Unskip");

    const checkError = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_CHECK_ERROR,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(checkError).toContain("Registry timed out");
  });

  it("renders sanitized release notes as inert text", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_SANITIZED_NOTES,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(html).toContain("alert(1) Fixed bold");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
  });

  it("shows rate-limit copy without breaking layout", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_AVAILABLE,
        checkBusy: false,
        checkNotice: "Checked too recently — wait a minute and try again.",
        onCheckNow: noop,
        onSkipToggle: noop,
        skipBusy: false,
      }),
    );
    expect(html).toContain("Checked too recently");
    expect(html).toContain("Check now");
  });
});