import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TelemetryConsentPromptEntry } from "./TelemetryConsentPrompt";
import { TELEMETRY_CONSENT_PROMPT_COPY } from "./telemetryPromptDecision";

describe("TelemetryConsentPromptEntry", () => {
  it("renders the prompt copy and actions", () => {
    const html = renderToStaticMarkup(
      createElement(TelemetryConsentPromptEntry, {
        copy: TELEMETRY_CONSENT_PROMPT_COPY,
        submitError: "",
        submitting: false,
        onShare: () => {},
        onDecline: () => {},
        onDismiss: () => {},
      }),
    );
    expect(html).toContain(TELEMETRY_CONSENT_PROMPT_COPY);
    expect(html).toContain("Share");
    expect(html).toContain("No thanks");
  });

  it("shows a submit error inline", () => {
    const html = renderToStaticMarkup(
      createElement(TelemetryConsentPromptEntry, {
        copy: TELEMETRY_CONSENT_PROMPT_COPY,
        submitError: "disk full",
        submitting: false,
        onShare: () => {},
        onDecline: () => {},
        onDismiss: () => {},
      }),
    );
    expect(html).toContain("disk full");
    expect(html).toContain("Share");
  });
});
