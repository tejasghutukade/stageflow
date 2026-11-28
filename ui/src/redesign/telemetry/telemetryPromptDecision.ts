import { TELEMETRY_PROMPT_VERSION, type TelemetryConsentState } from "./telemetryApi";

export type TelemetryPromptDecisionInput = {
  loading: boolean;
  error: boolean;
  state: TelemetryConsentState | null;
  promptVersion?: number;
  dismissed?: boolean;
};

export function shouldShowTelemetryPrompt(input: TelemetryPromptDecisionInput): boolean {
  const promptVersion = input.promptVersion ?? TELEMETRY_PROMPT_VERSION;
  if (input.dismissed) return false;
  if (input.loading || input.error || !input.state) return false;
  if (input.state.locked !== null) return false;
  if (input.state.forcedOn) return false;
  if (input.state.decidedAt === null) return true;
  if (input.state.promptedVersion === null) return false;
  return input.state.promptedVersion < promptVersion;
}

export const TELEMETRY_CONSENT_PROMPT_COPY =
  "Help improve Stageflow? Share anonymous usage counts (no prompts, files, names or secrets). Off unless you say yes. Change anytime in Settings → Privacy.";

export type TelemetrySubmitOutcome = "close" | "stay" | "close_locked";

export function telemetrySubmitOutcome(error: { status: number; code: string } | null): TelemetrySubmitOutcome {
  if (!error) return "close";
  if (error.status === 409 && error.code === "TELEMETRY_LOCKED") return "close_locked";
  return "stay";
}

export type TelemetryPromptSubmitPatch = {
  dismissed?: boolean;
  submitError?: string;
  consent?: TelemetryConsentState | null;
};

export function patchAfterTelemetrySubmit(
  outcome: TelemetrySubmitOutcome,
  next: TelemetryConsentState | null,
  errorMessage: string,
): TelemetryPromptSubmitPatch {
  if (outcome === "close") {
    return { consent: next, submitError: "", dismissed: false };
  }
  if (outcome === "close_locked") {
    return { dismissed: true, submitError: "" };
  }
  return { submitError: errorMessage };
}
