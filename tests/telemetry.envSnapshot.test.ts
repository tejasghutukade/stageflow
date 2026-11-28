import { afterEach, describe, expect, it } from "vitest";
import {
  childEnvWithOriginalTelemetryEnv,
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";

afterEach(() => {
  resetTelemetryEnvSnapshotForTests();
});

describe("childEnvWithOriginalTelemetryEnv", () => {
  it("drops DO_NOT_TRACK when the operator left it unset", () => {
    setTelemetryEnvSnapshotForTests({});
    const child = childEnvWithOriginalTelemetryEnv({
      DO_NOT_TRACK: "1",
      OPENUI_TELEMETRY_DISABLED: "1",
      STAGEFLOW_TELEMETRY: "1",
      CI: "true",
      PATH: "/usr/bin",
    });
    expect(Object.prototype.hasOwnProperty.call(child, "DO_NOT_TRACK")).toBe(false);
    expect(child.OPENUI_TELEMETRY_DISABLED).toBe("1");
    expect(child.STAGEFLOW_TELEMETRY).toBe("1");
    expect(child.CI).toBe("true");
    expect(child.PATH).toBe("/usr/bin");
  });

  it("keeps DO_NOT_TRACK when the snapshot recorded it", () => {
    setTelemetryEnvSnapshotForTests({ doNotTrack: "1" });
    const child = childEnvWithOriginalTelemetryEnv({
      DO_NOT_TRACK: "0",
      OPENUI_TELEMETRY_DISABLED: "1",
    });
    expect(child.DO_NOT_TRACK).toBe("1");
    expect(child.OPENUI_TELEMETRY_DISABLED).toBe("1");
  });

  it("restores a non-locking original value over the startup overwrite", () => {
    setTelemetryEnvSnapshotForTests({ doNotTrack: "0" });
    const child = childEnvWithOriginalTelemetryEnv({ DO_NOT_TRACK: "1" });
    expect(child.DO_NOT_TRACK).toBe("0");
  });
});
