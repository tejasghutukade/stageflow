import { BTN, BTN_PRIMARY, DialogShell, MONO } from "../evals/datasets/DialogShell";
import { MINOR_UPDATE_WARNING, minorWarningVisible, updateConfirmDisabled } from "./updatePanelModel";
import { UpdatePreflightLists } from "./UpdateApplySection";
import type { UpdatePreflightResult, UpdateStatus } from "./updateTypes";

export function UpdateConfirmDialog({
  status,
  preflight,
  preflightError,
  busy,
  onClose,
  onConfirm,
}: {
  status: UpdateStatus;
  preflight: UpdatePreflightResult | null;
  preflightError: string | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const version = status.latest ?? "";
  const disabled = busy || !preflight || updateConfirmDisabled(preflight);
  return (
    <DialogShell
      title="Confirm update"
      subtitle={`Install v${version}`}
      width="w-[520px]"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2 px-5 py-4">
          <button type="button" className={BTN} disabled={busy} onClick={onClose}>
            Back
          </button>
          <button
            type="button"
            className={BTN_PRIMARY}
            disabled={disabled}
            data-testid="update-confirm"
            onClick={onConfirm}
          >
            Update to v{version}
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 px-5 pb-5" data-testid="update-confirm-dialog">
        <p className="text-[13px] text-[var(--sf-text-2)]">
          Target version{" "}
          <span className={`text-[var(--sf-text-1)] ${MONO}`}>v{version}</span> — confirm twice by
          installing this exact version.
        </p>
        {minorWarningVisible(status.kind) ? (
          <p className="text-[13px] leading-[1.45] text-[var(--sf-needs)]">{MINOR_UPDATE_WARNING}</p>
        ) : null}
        {preflightError ? <p className="text-[13px] text-[var(--sf-fail)]">{preflightError}</p> : null}
        {preflight ? <UpdatePreflightLists preflight={preflight} /> : null}
        {!preflight && !preflightError ? (
          <p className="text-[13px] text-[var(--sf-text-3)]">Loading preflight…</p>
        ) : null}
      </div>
    </DialogShell>
  );
}