import { useCallback, useState } from "react";
import { LuDownload } from "react-icons/lu";
import {
  BTN,
  BTN_PRIMARY,
  DialogShell,
  LABEL,
  MONO,
} from "../evals/datasets/DialogShell";
import {
  checkUpdateNow,
  createHostBackup,
  skipUpdateVersion,
  unskipUpdateVersion,
} from "./updateApi";
import { UpdateCommandList } from "./UpdateCommandRows";
import {
  checksDisabledHeadline,
  formatCheckedAt,
  installMethodLabel,
  kindHeadline,
  lastCheckErrorLabel,
  MINOR_UPDATE_WARNING,
  minorWarningVisible,
  skipActionLabel,
} from "./updatePanelModel";
import type { UpdateStatus } from "./updateTypes";

export type UpdatePanelProps = {
  status: UpdateStatus;
  onClose: () => void;
  onStatus: (next: UpdateStatus) => void;
};

export function UpdatePanelBody({
  status,
  checkBusy,
  checkNotice,
  onCheckNow,
  onSkipToggle,
  skipBusy,
  backupBusy,
  backupNotice,
  onBackupNow,
}: {
  status: UpdateStatus;
  checkBusy: boolean;
  checkNotice: string;
  onCheckNow: () => void;
  onSkipToggle: () => void;
  skipBusy: boolean;
  backupBusy?: boolean;
  backupNotice?: string | null;
  onBackupNow?: () => void;
}) {
  return (
    <div className="flex flex-col gap-5 px-5 pb-5" data-testid="update-panel-body">
      {!status.checksEnabled ? (
        <p className="text-[13px] text-[var(--sf-text-2)]">
          {checksDisabledHeadline(status.checksDisabledReason)}
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1">
          <span className={LABEL}>Current</span>
          <span className={`text-[13px] text-[var(--sf-text-1)] ${MONO}`}>{status.current}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className={LABEL}>Latest</span>
          <span className={`text-[13px] text-[var(--sf-text-1)] ${MONO}`}>
            {status.latest ?? "—"}
          </span>
        </div>
      </div>

      {status.available && status.kind ? (
        <div className="flex flex-col gap-2">
          <span className="text-[13px] font-medium text-[var(--sf-text-1)]">
            {kindHeadline(status.kind)}
          </span>
          {minorWarningVisible(status.kind) ? (
            <p className="text-[13px] leading-[1.45] text-[var(--sf-needs)]">{MINOR_UPDATE_WARNING}</p>
          ) : null}
        </div>
      ) : null}

      {!status.nodeOk && status.available ? (
        <p className="text-[13px] text-[var(--sf-fail)]">
          This release needs Node.js {status.enginesNode ?? "newer than this Host runs"}.
        </p>
      ) : null}

      {status.releases.length > 0 ? (
        <div className="flex flex-col gap-3">
          <span className={LABEL}>Release notes</span>
          {status.releases.map((release) => (
            <div
              key={release.version}
              className="flex flex-col gap-1.5 rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-raised)] px-3 py-2.5"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className={`text-[13px] font-medium text-[var(--sf-text-1)] ${MONO}`}>
                  v{release.version}
                </span>
                <a
                  href={release.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-[var(--sf-text-2)] underline-offset-2 hover:text-[var(--sf-text-1)] hover:underline"
                >
                  GitHub
                </a>
              </div>
              {release.notes ? (
                <p className="whitespace-pre-wrap text-xs leading-[1.45] text-[var(--sf-text-2)]">
                  {release.notes}
                </p>
              ) : (
                <p className="text-xs text-[var(--sf-text-3)]">No release notes.</p>
              )}
            </div>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className={LABEL}>Install</span>
        <span className="text-[13px] text-[var(--sf-text-2)]">
          Detected {installMethodLabel(status.installMethod)}
        </span>
      </div>

      {status.available && status.capability.kind === "command" ? (
        <div className="flex flex-col gap-2">
          <span className={LABEL}>Update manually</span>
          <UpdateCommandList commands={status.capability.commands} />
          {status.installMethod === "docker" && onBackupNow ? (
            <div className="flex flex-col gap-1.5">
              <button
                type="button"
                className={`${BTN} self-start`}
                disabled={backupBusy}
                onClick={onBackupNow}
                data-testid="update-backup-now"
              >
                Back up now
              </button>
              {backupNotice ? (
                <p className="text-xs text-[var(--sf-text-2)]" data-testid="update-backup-notice">
                  {backupNotice}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className={LABEL}>Last checked</span>
        <span className="text-[13px] text-[var(--sf-text-2)]">{formatCheckedAt(status.checkedAt)}</span>
        {status.lastCheckError ? (
          <span className="text-xs text-[var(--sf-fail)]">
            {lastCheckErrorLabel(status.lastCheckError)}
          </span>
        ) : null}
      </div>

      {checkNotice ? <p className="text-xs text-[var(--sf-text-3)]">{checkNotice}</p> : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={BTN_PRIMARY}
          disabled={checkBusy || !status.checksEnabled}
          onClick={onCheckNow}
        >
          Check now
        </button>
        {status.latest && status.checksEnabled ? (
          <button type="button" className={BTN} disabled={skipBusy} onClick={onSkipToggle}>
            {skipActionLabel(status.skipped)}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function UpdatePanel({ status, onClose, onStatus }: UpdatePanelProps) {
  const [checkBusy, setCheckBusy] = useState(false);
  const [skipBusy, setSkipBusy] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [checkNotice, setCheckNotice] = useState("");
  const [backupNotice, setBackupNotice] = useState<string | null>(null);

  const onCheckNow = useCallback(async () => {
    if (checkBusy) return;
    setCheckNotice("");
    setCheckBusy(true);
    try {
      const result = await checkUpdateNow();
      onStatus(result.status);
      if (result.rateLimited) {
        setCheckNotice(lastCheckErrorLabel(result.code) ?? result.code);
      }
    } catch {
      setCheckNotice("Check failed");
    } finally {
      setCheckBusy(false);
    }
  }, [checkBusy, onStatus]);

  const onSkipToggle = useCallback(async () => {
    if (skipBusy) return;
    setSkipBusy(true);
    try {
      const next = status.skipped ? await unskipUpdateVersion() : await skipUpdateVersion();
      onStatus(next);
      if (next.skipped) onClose();
    } catch {
      // ignore
    } finally {
      setSkipBusy(false);
    }
  }, [onClose, onStatus, skipBusy, status.skipped]);

  const onBackupNow = useCallback(async () => {
    if (backupBusy) return;
    setBackupNotice(null);
    setBackupBusy(true);
    try {
      const result = await createHostBackup();
      setBackupNotice(`Backup written to ${result.path}`);
    } catch {
      setBackupNotice("Backup failed");
    } finally {
      setBackupBusy(false);
    }
  }, [backupBusy]);

  return (
    <DialogShell
      title="Stageflow update"
      subtitle={status.latest ? `v${status.latest} is available` : "Check for updates"}
      width="w-[560px]"
      onClose={onClose}
    >
      <div className="flex items-center gap-2 border-b border-[var(--sf-hairline)] px-5 py-3 text-[var(--sf-text-3)]">
        <LuDownload className="size-4" aria-hidden="true" />
        <span className="text-[13px]">
          {status.available
            ? "A newer stable release is available."
            : "You are up to date on the latest stable release."}
        </span>
      </div>
      <UpdatePanelBody
        status={status}
        checkBusy={checkBusy}
        checkNotice={checkNotice}
        onCheckNow={() => void onCheckNow()}
        onSkipToggle={() => void onSkipToggle()}
        skipBusy={skipBusy}
        backupBusy={backupBusy}
        backupNotice={backupNotice}
        onBackupNow={status.installMethod === "docker" ? () => void onBackupNow() : undefined}
      />
    </DialogShell>
  );
}