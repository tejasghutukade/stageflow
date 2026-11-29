import { describe, expect, it } from "vitest";
import { TELEMETRY_PROMPT_VERSION, type TelemetryConsentState } from "./telemetryApi";
import {
  patchAfterTelemetrySubmit,
  shouldShowTelemetryPrompt,
  TELEMETRY_CONSENT_PROMPT_COPY,
  telemetrySubmitOutcome,
} from "./telemetryPromptDecision";

const base: TelemetryConsentState = {
  enabled: false,
  storedEnabled: false,
  locked: null,
  forcedOn: false,
  installId: "00000000-0000-4000-8000-000000000001",
  promptedVersion: null,
  decidedAt: null,
};

describe("shouldShowTelemetryPrompt", () => {
  const cases: Array<{
    label: string;
    input: Parameters<typeof shouldShowTelemetryPrompt>[0];
    expected: boolean;
  }> = [
    {
      label: "undecided and unlocked shows",
      input: { loading: false, error: false, state: base },
      expected: true,
    },
    {
      label: "decided outside the prompt hides",
      input: {
        loading: false,
        error: false,
        state: {
          ...base,
          decidedAt: "2026-01-01T00:00:00.000Z",
          promptedVersion: null,
        },
      },
      expected: false,
    },
    {
      label: "promptedVersion 0 re-shows",
      input: {
        loading: false,
        error: false,
        state: {
          ...base,
          decidedAt: "2026-01-01T00:00:00.000Z",
          promptedVersion: 0,
        },
      },
      expected: true,
    },
    {
      label: "decided at current version hides",
      input: {
        loading: false,
        error: false,
        state: {
          ...base,
          decidedAt: "2026-01-01T00:00:00.000Z",
          promptedVersion: TELEMETRY_PROMPT_VERSION,
        },
      },
      expected: false,
    },
    {
      label: "locked env hides",
      input: { loading: false, error: false, state: { ...base, locked: "env" } },
      expected: false,
    },
    {
      label: "locked ci hides",
      input: { loading: false, error: false, state: { ...base, locked: "ci" } },
      expected: false,
    },
    {
      label: "forced on hides",
      input: {
        loading: false,
        error: false,
        state: { ...base, enabled: true, forcedOn: true },
      },
      expected: false,
    },
    {
      label: "older promptedVersion re-shows",
      input: {
        loading: false,
        error: false,
        state: {
          ...base,
          decidedAt: "2026-01-01T00:00:00.000Z",
          promptedVersion: TELEMETRY_PROMPT_VERSION - 1,
        },
      },
      expected: true,
    },
    {
      label: "loading hides",
      input: { loading: true, error: false, state: base },
      expected: false,
    },
    {
      label: "error hides",
      input: { loading: false, error: true, state: base },
      expected: false,
    },
    {
      label: "dismissed hides",
      input: { loading: false, error: false, state: base, dismissed: true },
      expected: false,
    },
  ];

  it.each(cases)("$label", ({ input, expected }) => {
    expect(shouldShowTelemetryPrompt(input)).toBe(expected);
  });
});

describe("telemetrySubmitOutcome", () => {
  it("closes on success", () => {
    expect(telemetrySubmitOutcome(null)).toBe("close");
  });

  it("stays open on ordinary failure", () => {
    expect(telemetrySubmitOutcome({ status: 500, code: "TELEMETRY_STORAGE_FAILED" })).toBe("stay");
  });

  it("closes on lock conflict", () => {
    expect(telemetrySubmitOutcome({ status: 409, code: "TELEMETRY_LOCKED" })).toBe("close_locked");
  });
});

describe("patchAfterTelemetrySubmit", () => {
  it("closes after success", () => {
    const next = {
      ...base,
      decidedAt: "2026-01-02T00:00:00.000Z",
      promptedVersion: TELEMETRY_PROMPT_VERSION,
    };
    expect(patchAfterTelemetrySubmit("close", next, "")).toEqual({
      consent: next,
      submitError: "",
      dismissed: false,
    });
    expect(
      shouldShowTelemetryPrompt({
        loading: false,
        error: false,
        state: next,
      }),
    ).toBe(false);
  });

  it("keeps the prompt open on failure", () => {
    expect(patchAfterTelemetrySubmit("stay", null, "disk full")).toEqual({ submitError: "disk full" });
  });

  it("closes on lock conflict", () => {
    expect(patchAfterTelemetrySubmit("close_locked", null, "locked")).toEqual({
      dismissed: true,
      submitError: "",
    });
  });
});

describe("TELEMETRY_CONSENT_PROMPT_COPY", () => {
  it("matches the required wording", () => {
    expect(TELEMETRY_CONSENT_PROMPT_COPY).toBe(
      "Help improve Stageflow? Share anonymous usage counts (no prompts, files, names or secrets). Off unless you say yes. Change anytime in Settings → Privacy.",
    );
  });
});
