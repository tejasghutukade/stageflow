import { describe, expect, it } from "vitest";
import {
  compareVersionsLoose,
  isNewerVersionAvailable,
  isStableRelease,
  updateReleaseKind,
} from "../src/update/semverCompare.js";

describe("update semver comparison", () => {
  it("ignores build metadata", () => {
    expect(compareVersionsLoose("1.0.0+build", "1.0.0")).toBe(0);
  });

  it("treats prereleases as non-stable", () => {
    expect(isStableRelease("1.0.0-beta.1")).toBe(false);
    expect(isStableRelease("1.0.0")).toBe(true);
  });

  it("detects patch, minor, and major", () => {
    expect(updateReleaseKind("1.0.0", "1.0.1")).toBe("patch");
    expect(updateReleaseKind("1.0.0", "1.1.0")).toBe("minor");
    expect(updateReleaseKind("1.0.0", "2.0.0")).toBe("major");
  });

  it("does not offer an update when current is newer than latest", () => {
    expect(isNewerVersionAvailable("1.1.0-beta.1", "1.0.0")).toBe(false);
    expect(isNewerVersionAvailable("1.2.0", "1.1.0")).toBe(false);
  });
});