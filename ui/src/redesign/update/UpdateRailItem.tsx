import { useState } from "react";
import { LuDownload } from "react-icons/lu";
import { showUpdateRailItem, updateRailLabel } from "./updatePanelModel";
import { UpdatePanel } from "./UpdatePanel";
import type { UpdateStatus } from "./updateTypes";

export function UpdateRailItem({
  status,
  onStatus,
  onReload,
}: {
  status: UpdateStatus | null;
  onStatus: (next: UpdateStatus) => void;
  onReload: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  if (!status || !showUpdateRailItem(status)) return null;

  return (
    <>
      <button
        type="button"
        className="flex h-[30px] w-full items-center gap-2 rounded-lg px-2.5 text-left"
        onClick={() => setOpen(true)}
      >
        <span
          className="block size-1.5 shrink-0 rounded-full bg-[var(--sf-needs)] shadow-[0px_0px_6px_rgba(245,181,68,0.8)]"
          aria-hidden="true"
        />
        <LuDownload className="size-3.5 shrink-0 text-[var(--sf-needs)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--sf-text-2)]">
          {updateRailLabel(status)}
        </span>
      </button>
      {open ? (
        <UpdatePanel
          status={status}
          onClose={() => setOpen(false)}
          onStatus={(next) => {
            onStatus(next);
            if (!showUpdateRailItem(next)) setOpen(false);
          }}
          onReload={onReload}
        />
      ) : null}
    </>
  );
}