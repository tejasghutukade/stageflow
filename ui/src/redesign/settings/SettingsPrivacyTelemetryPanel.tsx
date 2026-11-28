import { useCallback, useEffect, useRef, useState } from "react";
import {
  getTelemetryConsent,
  putTelemetryConsent,
  resetTelemetryInstallId,
  TELEMETRY_PROMPT_VERSION,
  TelemetryApiError,
  type TelemetryConsentState,
} from "../telemetry/telemetryApi";
import {
  formatTelemetryPropertyType,
  telemetryToggleDisabled,
  telemetryToggleNotice,
  telemetryToggleOn,
  type TelemetryHostState,
} from "../telemetry/telemetryPanelModel";
import { SettingsEyebrow } from "./SettingsSectionPanels";
import { LuActivity, LuRefreshCw, LuShield } from "react-icons/lu";

function TelemetrySwitch({
  on,
  disabled,
  busy,
  onToggle,
}: {
  on: boolean;
  disabled: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled || busy}
      data-testid="telemetry-toggle"
      className={`relative h-5 w-[34px] shrink-0 rounded-full transition-colors disabled:opacity-50${
        on
          ? " bg-[var(--sf-text-1)]"
          : " border border-[var(--sf-hairline-strong)] bg-[var(--sf-track-empty)]"
      }`}
      onClick={onToggle}
    >
      <span
        className={`absolute top-0.5 size-4 rounded-full transition-[left]${
          on
            ? " left-[14px] bg-[var(--sf-ground)]"
            : " left-0.5 bg-[var(--sf-text-3)]"
        }`}
      />
    </button>
  );
}

export type SettingsPrivacyTelemetryPanelViewProps = {
  loading: boolean;
  loadError: string | null;
  state: TelemetryHostState | null;
  toggleBusy: boolean;
  toggleError: string | null;
  resetConfirm: boolean;
  resetBusy: boolean;
  resetError: string | null;
  onToggle: () => void;
  onResetRequest: () => void;
  onResetConfirm: () => void;
  onResetCancel: () => void;
};

export function SettingsPrivacyTelemetryPanelView({
  loading,
  loadError,
  state,
  toggleBusy,
  toggleError,
  resetConfirm,
  resetBusy,
  resetError,
  onToggle,
  onResetRequest,
  onResetConfirm,
  onResetCancel,
}: SettingsPrivacyTelemetryPanelViewProps) {
  const notice = state ? telemetryToggleNotice(state) : null;
  const toggleOn = state ? telemetryToggleOn(state) : false;
  const toggleDisabled = state ? telemetryToggleDisabled(state) : true;

  return (
    <div className="flex flex-col gap-2.5">
      <SettingsEyebrow>Privacy & telemetry</SettingsEyebrow>
      {loadError ? (
        <p className="font-sans text-[13px] text-[var(--sf-fail)]" data-testid="telemetry-load-error">
          {loadError}
        </p>
      ) : null}
      <div className="flex flex-col overflow-clip rounded-xl border border-[var(--sf-hairline)] bg-[var(--sf-panel)]">
        <div className="flex h-[52px] items-center gap-3 border-b border-b-[var(--sf-hairline)] px-3.5 py-0">
          <LuShield className="size-[15px] shrink-0 text-[var(--sf-text-2)]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <span className="block font-sans text-[13px] font-medium text-[var(--sf-text-1)]">
              Share anonymous usage counts
            </span>
            <span className="mt-0.5 block font-sans text-xs text-[var(--sf-text-3)]">
              No prompts, file paths, names, or secrets. Off unless you turn this on.
            </span>
          </div>
          {loading ? (
            <span className="h-5 w-[34px] shrink-0 animate-pulse rounded-full bg-[var(--sf-raised)]" />
          ) : (
            <TelemetrySwitch
              on={toggleOn}
              disabled={toggleDisabled}
              busy={toggleBusy}
              onToggle={onToggle}
            />
          )}
        </div>
        {notice ? (
          <p
            className="border-b border-b-[var(--sf-hairline)] px-3.5 py-2.5 font-sans text-xs text-[var(--sf-text-3)]"
            data-testid="telemetry-lock-notice"
          >
            {notice}
          </p>
        ) : null}
        <div className="flex flex-col gap-1 border-b border-b-[var(--sf-hairline)] px-3.5 py-3">
          <span className="font-sans text-xs text-[var(--sf-text-3)]">Install ID</span>
          <code
            className="font-['Geist_Mono',monospace] text-[13px] text-[var(--sf-text-1)]"
            data-testid="telemetry-install-id"
          >
            {loading ? "…" : (state?.installId ?? "—")}
          </code>
        </div>
        <div className="border-b border-b-[var(--sf-hairline)] px-3.5 py-3">
          <span className="block font-sans text-[13px] font-medium text-[var(--sf-text-1)]">
            What we may send
          </span>
          <p className="mt-0.5 font-sans text-xs text-[var(--sf-text-3)]">
            Every event and property comes from the Host registry.
          </p>
          {loading ? (
            <p className="mt-2 font-sans text-xs text-[var(--sf-text-3)]">Loading…</p>
          ) : state?.registry.length ? (
            <ul className="mt-3 flex flex-col gap-3" data-testid="telemetry-registry">
              {state.registry.map((event) => (
                <li key={event.name} className="flex flex-col gap-1">
                  <span className="font-['Geist_Mono',monospace] text-[13px] text-[var(--sf-text-1)]">
                    {event.name}
                  </span>
                  <span className="font-sans text-xs text-[var(--sf-text-2)]">
                    {event.description}
                  </span>
                  {event.properties.length ? (
                    <ul className="mt-1 flex flex-col gap-1 pl-2">
                      {event.properties.map((property) => (
                        <li
                          key={`${event.name}:${property.name}`}
                          className="font-sans text-xs text-[var(--sf-text-3)]"
                        >
                          <span className="font-['Geist_Mono',monospace] text-[11px] text-[var(--sf-text-2)]">
                            {property.name}
                          </span>
                          {property.optional ? " (optional)" : ""}
                          {" · "}
                          {formatTelemetryPropertyType(property)}
                          {" — "}
                          {property.description}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 font-sans text-xs text-[var(--sf-text-3)]">No events listed.</p>
          )}
        </div>
        <div className="px-3.5 py-3">
          <RecentEventsHeader />
          {loading ? (
            <p className="mt-2 font-sans text-xs text-[var(--sf-text-3)]">Loading…</p>
          ) : !state?.enabled ? (
            <p className="mt-2 font-sans text-xs text-[var(--sf-text-3)]" data-testid="telemetry-recent-empty">
              Telemetry is off — nothing has been queued or sent.
            </p>
          ) : state.recent.length === 0 ? (
            <p className="mt-2 font-sans text-xs text-[var(--sf-text-3)]" data-testid="telemetry-recent-empty">
              No events yet.
            </p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2" data-testid="telemetry-recent">
              {state.recent.map((event, index) => (
                <li
                  key={`${event.at}:${event.name}:${index}`}
                  className="rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-ground)] px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-['Geist_Mono',monospace] text-[13px] text-[var(--sf-text-1)]">
                      {event.name}
                    </span>
                    <span
                      className={`font-sans text-[11px] font-medium uppercase tracking-wide${
                        event.state === "sent"
                          ? " text-[var(--sf-ok)]"
                          : " text-[var(--sf-queued)]"
                      }`}
                    >
                      {event.state}
                    </span>
                    <span className="font-['Geist_Mono',monospace] text-[11px] text-[var(--sf-text-3)]">
                      {event.at}
                    </span>
                  </div>
                  <pre className="mt-1 overflow-x-auto font-['Geist_Mono',monospace] text-[11px] leading-relaxed text-[var(--sf-text-2)]">
                    {JSON.stringify(event.properties, null, 2)}
                  </pre>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="border-t border-t-[var(--sf-hairline)] px-3.5 py-3">
          {resetConfirm ? (
            <div
              className="flex flex-col gap-2 rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-ground)] p-3"
              data-testid="telemetry-reset-confirm"
            >
              <p className="font-sans text-[13px] text-[var(--sf-text-1)]">
                Reset install ID? Past and future events will not be linked.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={resetBusy}
                  className="h-8 rounded-lg border border-[var(--sf-hairline-strong)] bg-[var(--sf-raised)] px-3 font-sans text-[13px] font-medium text-[var(--sf-text-1)] disabled:opacity-50"
                  data-testid="telemetry-reset-confirm-btn"
                  onClick={onResetConfirm}
                >
                  {resetBusy ? "Resetting…" : "Reset ID"}
                </button>
                <button
                  type="button"
                  disabled={resetBusy}
                  className="h-8 rounded-lg px-3 font-sans text-[13px] text-[var(--sf-text-2)] disabled:opacity-50"
                  data-testid="telemetry-reset-cancel-btn"
                  onClick={onResetCancel}
                >
                  Cancel
                </button>
              </div>
              {resetError ? (
                <p className="font-sans text-xs text-[var(--sf-fail)]" data-testid="telemetry-reset-error">
                  {resetError}
                </p>
              ) : null}
            </div>
          ) : (
            <button
              type="button"
              disabled={loading || resetBusy}
              className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--sf-hairline-strong)] bg-[var(--sf-raised)] px-3 font-sans text-[13px] font-medium text-[var(--sf-text-1)] disabled:opacity-50"
              data-testid="telemetry-reset-request"
              onClick={onResetRequest}
            >
              <LuRefreshCw className="size-3.5 text-[var(--sf-text-2)]" aria-hidden="true" />
              Reset install ID
            </button>
          )}
        </div>
      </div>
      {toggleError ? (
        <p className="font-sans text-[13px] text-[var(--sf-fail)]" data-testid="telemetry-toggle-error">
          {toggleError}
        </p>
      ) : null}
    </div>
  );
}

function RecentEventsHeader() {
  return (
    <div className="flex items-center gap-2">
      <LuActivity className="size-[15px] text-[var(--sf-text-2)]" aria-hidden="true" />
      <span className="font-sans text-[13px] font-medium text-[var(--sf-text-1)]">
        Recent events
      </span>
    </div>
  );
}

function mergeConsent(
  current: TelemetryHostState | null,
  consent: TelemetryConsentState,
): TelemetryHostState {
  return {
    ...consent,
    recent: current?.recent ?? [],
    registry: current?.registry ?? [],
  };
}

export function SettingsPrivacyTelemetryPanel() {
  const [state, setState] = useState<TelemetryHostState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const recentRefresh = useRef(0);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await getTelemetryConsent();
      setState(next);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const applyConsent = useCallback((consent: TelemetryConsentState) => {
    setState((current) => mergeConsent(current, consent));
  }, []);

  const refreshRecentQuietly = useCallback(() => {
    const token = ++recentRefresh.current;
    void getTelemetryConsent()
      .then((next) => {
        if (token !== recentRefresh.current) return;
        setState((current) => (current ? { ...current, recent: next.recent } : current));
      })
      .catch(() => {});
  }, []);

  async function onToggle() {
    if (!state || telemetryToggleDisabled(state)) return;
    const nextEnabled = !state.enabled;
    setToggleBusy(true);
    setToggleError(null);
    try {
      const consent = await putTelemetryConsent({
        enabled: nextEnabled,
        promptedVersion: TELEMETRY_PROMPT_VERSION,
      });
      applyConsent(consent);
      refreshRecentQuietly();
    } catch (err) {
      const message =
        err instanceof TelemetryApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      setToggleError(message);
    } finally {
      setToggleBusy(false);
    }
  }

  async function onResetConfirm() {
    setResetBusy(true);
    setResetError(null);
    try {
      const consent = await resetTelemetryInstallId();
      applyConsent(consent);
      setResetConfirm(false);
      refreshRecentQuietly();
    } catch (err) {
      const message =
        err instanceof TelemetryApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      setResetError(message);
    } finally {
      setResetBusy(false);
    }
  }

  return (
    <SettingsPrivacyTelemetryPanelView
      loading={loading}
      loadError={loadError}
      state={state}
      toggleBusy={toggleBusy}
      toggleError={toggleError}
      resetConfirm={resetConfirm}
      resetBusy={resetBusy}
      resetError={resetError}
      onToggle={() => void onToggle()}
      onResetRequest={() => {
        setResetError(null);
        setResetConfirm(true);
      }}
      onResetConfirm={() => void onResetConfirm()}
      onResetCancel={() => {
        setResetConfirm(false);
        setResetError(null);
      }}
    />
  );
}
