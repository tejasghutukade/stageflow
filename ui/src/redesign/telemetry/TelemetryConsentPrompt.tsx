import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { LuX } from "react-icons/lu";
import {
  controlTokenReady,
  subscribeControlTokenRequired,
  wasControlTokenRequired,
} from "../../api/controlToken";
import {
  getTelemetryConsent,
  putTelemetryConsent,
  TELEMETRY_PROMPT_VERSION,
  TelemetryApiError,
  type TelemetryConsentState,
} from "./telemetryApi";
import {
  shouldShowTelemetryPrompt,
  TELEMETRY_CONSENT_PROMPT_COPY,
  patchAfterTelemetrySubmit,
  telemetrySubmitOutcome,
} from "./telemetryPromptDecision";
import { useMay } from "../../access";
import { capabilityKnown, useHostInfo } from "../../hostInfo";

export function TelemetryConsentPrompt() {
  const mayManage = useMay("manage");
  const usageData = capabilityKnown(useHostInfo(), "usage_data");
  const [gateOpen, setGateOpen] = useState(wasControlTokenRequired);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState(false);
  const [consent, setConsent] = useState<TelemetryConsentState | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    return subscribeControlTokenRequired(() => setGateOpen(true));
  }, []);

  useEffect(() => {
    if (usageData !== true) return;
    if (gateOpen) {
      setLoading(true);
      setFetchError(false);
      setConsent(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setFetchError(false);
    void controlTokenReady.then(async () => {
      if (cancelled || wasControlTokenRequired()) return;
      try {
        const state = await getTelemetryConsent();
        if (cancelled) return;
        setConsent(state);
        setFetchError(false);
      } catch {
        if (cancelled) return;
        setConsent(null);
        setFetchError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [gateOpen, usageData]);

  const visible = usageData === true && mayManage && !gateOpen &&
    shouldShowTelemetryPrompt({ loading, error: fetchError, state: consent, dismissed });

  const submit = useCallback(async (enabled: boolean) => {
    if (submitting) return;
    setSubmitError("");
    setSubmitting(true);
    try {
      const next = await putTelemetryConsent({
        enabled,
        promptedVersion: TELEMETRY_PROMPT_VERSION,
      });
      const patch = patchAfterTelemetrySubmit("close", next, "");
      if (patch.consent !== undefined) setConsent(patch.consent);
      if (patch.dismissed !== undefined) setDismissed(patch.dismissed);
      if (patch.submitError !== undefined) setSubmitError(patch.submitError);
    } catch (error) {
      const apiError =
        error instanceof TelemetryApiError
          ? error
          : new TelemetryApiError("TELEMETRY_FAILED", 0, "Could not save telemetry preference.");
      const outcome = telemetrySubmitOutcome(apiError);
      const patch = patchAfterTelemetrySubmit(outcome, null, apiError.message);
      if (patch.dismissed !== undefined) setDismissed(patch.dismissed);
      if (patch.submitError !== undefined) setSubmitError(patch.submitError);
    } finally {
      setSubmitting(false);
    }
  }, [submitting]);

  if (!visible) return null;

  return createPortal(
    <Entry
      copy={TELEMETRY_CONSENT_PROMPT_COPY}
      submitError={submitError}
      submitting={submitting}
      onShare={() => void submit(true)}
      onDecline={() => void submit(false)}
      onDismiss={() => setDismissed(true)}
    />,
    document.body,
  );
}

type EntryProps = {
  copy: string;
  submitError: string;
  submitting: boolean;
  onShare: () => void;
  onDecline: () => void;
  onDismiss: () => void;
};

export function TelemetryConsentPromptEntry({
  copy,
  submitError,
  submitting,
  onShare,
  onDecline,
  onDismiss,
}: EntryProps) {
  return (
    <Entry
      copy={copy}
      submitError={submitError}
      submitting={submitting}
      onShare={onShare}
      onDecline={onDecline}
      onDismiss={onDismiss}
    />
  );
}

function Entry({
  copy,
  submitError,
  submitting,
  onShare,
  onDecline,
  onDismiss,
}: EntryProps) {
  return (
    <div
      role="dialog"
      aria-labelledby="telemetry-consent-title"
      className="pointer-events-auto fixed bottom-6 right-6 z-[60] flex w-[min(380px,calc(100vw-3rem))] flex-col gap-3 rounded-xl border border-[var(--sf-hairline-strong)] bg-[var(--sf-panel)] px-3.5 py-3 font-sans shadow-[0px_16px_48px_rgba(0,0,0,0.55)]"
    >
      <div className="flex items-start gap-2">
        <p id="telemetry-consent-title" className="min-w-0 flex-1 text-[13px] leading-snug text-[var(--sf-text-1)]">
          {copy}
        </p>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          disabled={submitting}
          className="-m-1 flex size-[22px] shrink-0 items-center justify-center rounded-md hover:bg-[var(--sf-active)] disabled:opacity-60"
        >
          <LuX className="size-3.5 text-[var(--sf-text-3)]" aria-hidden />
        </button>
      </div>
      {submitError ? (
        <p className="text-xs text-[var(--sf-fail)]" role="alert">
          {submitError}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onShare}
          disabled={submitting}
          className="h-8 rounded-lg bg-[var(--sf-text-1)] px-3 font-sans text-[13px] font-medium text-[var(--sf-ground)] disabled:opacity-60"
        >
          Share
        </button>
        <button
          type="button"
          onClick={onDecline}
          disabled={submitting}
          className="h-8 rounded-lg border border-[var(--sf-hairline-strong)] bg-[var(--sf-raised)] px-3 font-sans text-[13px] font-medium text-[var(--sf-text-2)] disabled:opacity-60"
        >
          No thanks
        </button>
      </div>
    </div>
  );
}
