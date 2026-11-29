import { describe, expect, it } from "vitest";
import type { TelemetryConsentState } from "./telemetryApi";
import {
  formatTelemetryPropertyType,
  telemetryToggleDisabled,
  telemetryToggleNotice,
  telemetryToggleOn,
} from "./telemetryPanelModel";

const base: TelemetryConsentState = {
  enabled: false,
  storedEnabled: false,
  locked: null,
  forcedOn: false,
  installId: "00000000-0000-4000-8000-000000000001",
  promptedVersion: null,
  decidedAt: null,
};

describe("telemetryPanelModel", () => {
  it("reflects enabled and lock state on the toggle", () => {
    expect(telemetryToggleOn({ ...base, enabled: true })).toBe(true);
    expect(telemetryToggleDisabled({ ...base, locked: "env" })).toBe(true);
    expect(telemetryToggleDisabled({ ...base, forcedOn: true, enabled: true })).toBe(true);
    expect(telemetryToggleDisabled(base)).toBe(false);
  });

  it("formats enum property types with allowed values", () => {
    expect(
      formatTelemetryPropertyType({
        name: "status",
        type: "enum",
        description: "",
        optional: false,
        values: ["a", "b"],
      }),
    ).toBe("enum (a, b)");
  });

  it("surfaces lock and forced-on notices", () => {
    expect(telemetryToggleNotice({ ...base, locked: "ci" })).toBe(
      "CI=true locks telemetry off.",
    );
    expect(
      telemetryToggleNotice({ ...base, enabled: true, forcedOn: true }),
    ).toBe("STAGEFLOW_TELEMETRY=1 forces telemetry on.");
  });
});
