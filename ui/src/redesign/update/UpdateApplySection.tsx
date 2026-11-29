import { BTN, LABEL, MONO } from "../evals/datasets/DialogShell";
import {
  APPLY_PROGRESS_STEPS,
  applyStepIndex,
  applyStepLabel,
  drainWaitingCopy,
  lastOutcomeHeadline,
  preflightBlockerLabel,
  preflightWarningLabel,
  showUpdateCancel,
} from "./updatePanelModel";
import type { UpdateApplyState, UpdatePreflightResult, UpdateStatus } from "./updateTypes";

export function UpdateApplyProgress({ apply }: { apply: UpdateApplyState }) {
  const activeIndex = applyStepIndex(apply.step);
  return (
    <div className="flex flex-col gap-2">
      <span className={LABEL}>Update progress</span>
      <ol className="flex flex-col gap-1.5" data-testid="update-apply-progress">
        {APPLY_PROGRESS_STEPS.map((step, index) => {
          const state =
            index < activeIndex ? "done" : index === activeIndex ? "active" : "pending";
          return (
            <li
              key={step}
              className={`flex flex-col gap-0.5 text-[13px] ${
                state === "active"
                  ? "text-[var(--sf-text-1)]"
                  : state === "done"
                    ? "text-[var(--sf-ok)]"
                    : "text-[var(--sf-text-3)]"
              }`}
              data-step={step}
              data-state={state}
            >
              <span className="font-medium">{applyStepLabel(step)}</span>
              {state === "active" && apply.step === "draining" ? (
                <span className="text-xs text-[var(--sf-text-2)]">{drainWaitingCopy(apply)}</span>
              ) : null}
            </li>
          );
        })}
        {apply.step === "rolling_back" ? (
          <li className="text-[13px] font-medium text-[var(--sf-needs)]" data-step="rolling_back" data-state="active">
            {applyStepLabel("rolling_back")}
          </li>
        ) : null}
      </ol>
    </div>
  );
}

export function UpdateLastOutcomeBlock({ status }: { status: UpdateStatus }) {
  const outcome = status.lastOutcome;
  if (!outcome) return null;
  const headline = lastOutcomeHeadline(outcome);
  const fail =
    outcome.status === "rolled_back" ||
    outcome.status === "failed_manual" ||
    outcome.status === "interrupted" ||
    outcome.status === "failed" ||
    outcome.code === "update_drain_timeout";
  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-raised)] px-3 py-2.5"
      data-testid="update-last-outcome"
    >
      {headline ? (
        <span className={`text-[13px] font-medium ${fail ? "text-[var(--sf-fail)]" : "text-[var(--sf-ok)]"}`}>
          {headline}
        </span>
      ) : null}
      {outcome.code ? (
        <span className={`text-xs text-[var(--sf-text-2)] ${MONO}`}>
          {outcome.code} at {outcome.step}
        </span>
      ) : null}
      {outcome.recoveryInstructions ? (
        <p className="whitespace-pre-wrap text-xs leading-[1.45] text-[var(--sf-text-2)]">
          {outcome.recoveryInstructions}
        </p>
      ) : null}
    </div>
  );
}

export function UpdatePostReloadBanner({ status }: { status: UpdateStatus }) {
  const stored =
    typeof sessionStorage !== "undefined" ? sessionStorage.getItem("stageflow-update-success-version") : null;
  if (!stored || stored !== status.current) return null;
  sessionStorage.removeItem("stageflow-update-success-version");
  const url = status.releases.find((r) => r.version === stored)?.url;
  return (
    <div
      className="flex flex-col gap-1 rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-raised)] px-3 py-2.5"
      data-testid="update-success-banner"
    >
      <span className="text-[13px] font-medium text-[var(--sf-ok)]">Updated to v{stored}</span>
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-[var(--sf-text-2)] underline-offset-2 hover:underline"
        >
          Release notes on GitHub
        </a>
      ) : null}
    </div>
  );
}

export function UpdatePreflightLists({ preflight }: { preflight: UpdatePreflightResult }) {
  return (
    <div className="flex flex-col gap-3" data-testid="update-preflight">
      {preflight.blockers.length > 0 ? (
        <label className="flex flex-col gap-1.5">
          <span className={LABEL}>Blockers</span>
          <ul className="flex flex-col gap-1 text-[13px] text-[var(--sf-fail)]">
            {preflight.blockers.map((item, index) => (
              <li key={`${item.code}-${index}`}>{preflightBlockerLabel(item)}</li>
            ))}
          </ul>
        </label>
      ) : null}
      {preflight.warnings.length > 0 ? (
        <label className="flex flex-col gap-1.5">
          <span className={LABEL}>Warnings</span>
          <ul className="flex flex-col gap-1 text-[13px] text-[var(--sf-needs)]">
            {preflight.warnings.map((item, index) => (
              <li key={`${item.code}-${index}`}>{preflightWarningLabel(item)}</li>
            ))}
          </ul>
        </label>
      ) : null}
      <div className="flex flex-col gap-1">
        <span className={LABEL}>Backup</span>
        <span className="text-[13px] text-[var(--sf-text-2)]">
          Needs {formatBackupLine(preflight)} on the data volume before install.
        </span>
      </div>
    </div>
  );
}

function formatBackupLine(preflight: UpdatePreflightResult): string {
  const { estimatedBytes, freeBytes, requiredBytes } = preflight.backup;
  return `${formatBytes(estimatedBytes)} estimated backup · ${formatBytes(requiredBytes)} required · ${formatBytes(freeBytes)} free`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function UpdateCancelButton({
  apply,
  busy,
  onCancel,
}: {
  apply: UpdateApplyState | null;
  busy: boolean;
  onCancel: () => void;
}) {
  if (!showUpdateCancel(apply)) return null;
  return (
    <button type="button" className={BTN} disabled={busy} data-testid="update-cancel" onClick={onCancel}>
      Cancel update
    </button>
  );
}