import { describe, expect, it } from "vitest";
import {
  FIXTURE_APPLY_DRAINING,
  FIXTURE_AVAILABLE,
  FIXTURE_CHECK_ERROR,
  FIXTURE_CHECKS_DISABLED,
  FIXTURE_HIDDEN_UP_TO_DATE,
  FIXTURE_NODE_UNSUPPORTED,
  FIXTURE_SKIPPED,
} from "./updateFixtures";
import { showUpdateRailItem, skipActionLabel, updateApplyInProgress, updateRailLabel } from "./updatePanelModel";

describe("updatePanelModel rail visibility", () => {
  it("shows the rail item only when an update is available and not skipped", () => {
    expect(showUpdateRailItem(FIXTURE_AVAILABLE)).toBe(true);
    expect(showUpdateRailItem(FIXTURE_SKIPPED)).toBe(false);
    expect(showUpdateRailItem(FIXTURE_HIDDEN_UP_TO_DATE)).toBe(false);
    expect(showUpdateRailItem(FIXTURE_CHECKS_DISABLED)).toBe(false);
    expect(showUpdateRailItem(FIXTURE_CHECK_ERROR)).toBe(false);
    expect(showUpdateRailItem(null)).toBe(false);
  });

  it("still shows the rail when Node does not meet engines", () => {
    expect(showUpdateRailItem(FIXTURE_NODE_UNSUPPORTED)).toBe(true);
  });

  it("labels the rail with the latest version", () => {
    expect(updateRailLabel(FIXTURE_AVAILABLE)).toBe("Update available · v0.10.0");
  });

  it("shows applying copy on the rail and detects in-progress apply", () => {
    expect(updateApplyInProgress(FIXTURE_APPLY_DRAINING)).toBe(true);
    expect(updateRailLabel(FIXTURE_APPLY_DRAINING)).toContain("Updating");
    expect(updateRailLabel(FIXTURE_APPLY_DRAINING)).toContain("Draining");
  });

  it("switches skip action copy", () => {
    expect(skipActionLabel(false)).toBe("Skip this version");
    expect(skipActionLabel(true)).toBe("Unskip");
  });
});