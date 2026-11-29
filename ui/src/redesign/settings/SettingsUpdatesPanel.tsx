import { useCallback, useState } from "react";
import { LuDownload } from "react-icons/lu";
import { BTN, BTN_PRIMARY } from "../evals/datasets/DialogShell";
import { settingsPath } from "./SettingsNav";
import { SettingsEyebrow } from "./SettingsSectionPanels";
import { UpdatePanel } from "../update/UpdatePanel";
import {
  checkUpdateNow,
  putUpdateChecksEnabled,
  unskipUpdateVersion,
} from "../update/updateApi";
import { useUpdateStatus } from "../update/useUpdateStatus";
import { useUpdateReconnectWatcher } from "../update/useUpdateReconnectWatcher";
import {
  checksDisabledHeadline,
  formatCheckedAt,
  lastCheckErrorLabel,
  updateChecksToggleDisabled,
  updateChecksToggleNotice,
} from "../update/updatePanelModel";

function ChecksSwitch({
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
      data-testid="update-checks-toggle"
      className={`relative h-5 w-[34px] shrink-0 rounded-full transition-colors disabled:opacity-50${
        on ? " bg-[var(--sf-text-1)]" : " border border-[var(--sf-hairline-strong)] bg-[var(--sf-track-empty)]"
      }`}
      onClick={onToggle}
    >
      <span
        className={`absolute top-0.5 size-4 rounded-full transition-[left]${
          on ? " left-[14px] bg-[var(--sf-ground)]" : " left-0.5 bg-[var(--sf-text-3)]"
        }`}
      />
    </button>
  );
}

export function SettingsUpdatesPanelView({
  status,
  loading,
  toggleBusy,
  checkBusy,
  unskipBusy,
  checkNotice,
  panelOpen,
  onToggle,
  onCheckNow,
  onUnskip,
  onOpenPanel,
  onClosePanel,
  onStatus,
  onReload,
}: {
  status: ReturnType<typeof useUpdateStatus>["status"];
  loading: boolean;
  toggleBusy: boolean;
  checkBusy: boolean;
  unskipBusy: boolean;
  checkNotice: string;
  panelOpen: boolean;
  onToggle: () => void;
  onCheckNow: () => void;
  onUnskip: () => void;
  onOpenPanel: () => void;
  onClosePanel: () => void;
  onStatus: (next: NonNullable<typeof status>) => void;
  onReload: () => Promise<void>;
}) {
  const notice = status ? updateChecksToggleNotice(status) : null;
  const toggleDisabled = status ? updateChecksToggleDisabled(status) : true;
  const toggleOn = status?.checksEnabled ?? false;

  return (
    <div className="flex flex-col gap-2.5" data-testid="settings-updates-panel">
      <SettingsEyebrow>Updates</SettingsEyebrow>
      <div className="flex flex-col overflow-clip rounded-xl border border-[var(--sf-hairline)] bg-[var(--sf-panel)]">
        <div className="flex h-[52px] items-center gap-3 border-b border-b-[var(--sf-hairline)] px-3.5">
          <LuDownload className="size-[15px] shrink-0 text-[var(--sf-text-2)]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <span className="block font-sans text-[13px] font-medium text-[var(--sf-text-1)]">
              Check for Stageflow releases
            </span>
            <span className="mt-0.5 block font-sans text-xs text-[var(--sf-text-3)]">
              Background lookups use your configured npm registry. No identifiers are sent.
            </span>
          </div>
          {loading ? (
            <span className="h-5 w-[34px] shrink-0 animate-pulse rounded-full bg-[var(--sf-raised)]" />
          ) : (
            <ChecksSwitch on={toggleOn} disabled={toggleDisabled} busy={toggleBusy} onToggle={onToggle} />
          )}
        </div>
        {notice ? (
          <p className="border-b border-b-[var(--sf-hairline)] px-3.5 py-2.5 text-xs text-[var(--sf-text-3)]">
            {notice}
          </p>
        ) : null}
        {status && !status.checksEnabled ? (
          <p className="border-b border-b-[var(--sf-hairline)] px-3.5 py-2.5 text-[13px] text-[var(--sf-text-2)]">
            {checksDisabledHeadline(status.checksDisabledReason)}
          </p>
        ) : null}
        {status ? (
          <div className="flex flex-col gap-3 px-3.5 py-3.5">
            <div className="grid grid-cols-2 gap-3 text-[13px]">
              <span className="text-[var(--sf-text-3)]">Current</span>
              <span className="font-['Geist_Mono',monospace] text-[var(--sf-text-1)]">{status.current}</span>
              <span className="text-[var(--sf-text-3)]">Latest</span>
              <span className="font-['Geist_Mono',monospace] text-[var(--sf-text-1)]">{status.latest ?? "—"}</span>
              <span className="text-[var(--sf-text-3)]">Last checked</span>
              <span className="text-[var(--sf-text-2)]">{formatCheckedAt(status.checkedAt)}</span>
            </div>
            {status.lastCheckError ? (
              <p className="text-xs text-[var(--sf-fail)]">{lastCheckErrorLabel(status.lastCheckError)}</p>
            ) : null}
            {checkNotice ? <p className="text-xs text-[var(--sf-text-3)]">{checkNotice}</p> : null}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={checkBusy || !status.checksEnabled}
                data-testid="settings-update-check-now"
                onClick={onCheckNow}
              >
                Check now
              </button>
              {status.skipped && status.latest ? (
                <button type="button" className={BTN} disabled={unskipBusy} data-testid="settings-update-unskip" onClick={onUnskip}>
                  Unskip v{status.latest}
                </button>
              ) : null}
              <button type="button" className={BTN} data-testid="settings-update-open-panel" onClick={onOpenPanel}>
                Release notes and update
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {panelOpen && status ? (
        <UpdatePanel
          status={status}
          onClose={onClosePanel}
          onStatus={onStatus}
          onReload={onReload}
        />
      ) : null}
    </div>
  );
}

export function SettingsUpdatesPanel() {
  const update = useUpdateStatus();
  useUpdateReconnectWatcher(update.status);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [checkBusy, setCheckBusy] = useState(false);
  const [unskipBusy, setUnskipBusy] = useState(false);
  const [checkNotice, setCheckNotice] = useState("");
  const [panelOpen, setPanelOpen] = useState(false);

  const onToggle = useCallback(async () => {
    if (!update.status || toggleBusy) return;
    setToggleBusy(true);
    try {
      const next = await putUpdateChecksEnabled(!update.status.checksEnabled);
      update.setStatus(next);
    } catch {
      // ignore
    } finally {
      setToggleBusy(false);
    }
  }, [toggleBusy, update]);

  const onCheckNow = useCallback(async () => {
    if (checkBusy) return;
    setCheckNotice("");
    setCheckBusy(true);
    try {
      const result = await checkUpdateNow();
      update.setStatus(result.status);
      if (result.rateLimited) {
        setCheckNotice(lastCheckErrorLabel(result.code) ?? result.code);
      }
    } catch {
      setCheckNotice("Check failed");
    } finally {
      setCheckBusy(false);
    }
  }, [checkBusy, update]);

  const onUnskip = useCallback(async () => {
    if (unskipBusy) return;
    setUnskipBusy(true);
    try {
      const next = await unskipUpdateVersion();
      update.setStatus(next);
    } catch {
      // ignore
    } finally {
      setUnskipBusy(false);
    }
  }, [unskipBusy, update]);

  return (
    <SettingsUpdatesPanelView
      status={update.status}
      loading={update.loading}
      toggleBusy={toggleBusy}
      checkBusy={checkBusy}
      unskipBusy={unskipBusy}
      checkNotice={checkNotice}
      panelOpen={panelOpen}
      onToggle={() => void onToggle()}
      onCheckNow={() => void onCheckNow()}
      onUnskip={() => void onUnskip()}
      onOpenPanel={() => setPanelOpen(true)}
      onClosePanel={() => setPanelOpen(false)}
      onStatus={update.setStatus}
      onReload={update.reload}
    />
  );
}

export function settingsUpdatesDeepLink(): string {
  return `#${settingsPath("updates")}`;
}