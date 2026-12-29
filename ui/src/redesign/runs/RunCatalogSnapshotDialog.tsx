import { useCallback, useEffect, useState } from "react";
import { LuFileText, LuSave, LuX } from "react-icons/lu";
import {
  fetchRunCatalogSnapshot,
  saveRunCatalog,
  type RunCatalogSnapshot,
  type RunDetail,
} from "../../api";
import {
  runCatalogDiskStatusLabel,
  runCatalogDiskStatusTone,
} from "./runCatalogSnapshotLabels";

const MONO = "font-['Geist_Mono',monospace]";

function toneClass(tone: "ok" | "warn" | "muted"): string {
  if (tone === "ok") return "text-[var(--sf-ok)]";
  if (tone === "warn") return "text-[#f5b544]";
  return "text-[var(--sf-text-3)]";
}

export function RunCatalogSnapshotDialog({
  run,
  open,
  onClose,
}: {
  run: RunDetail;
  open: boolean;
  onClose: () => void;
}) {
  const [snapshot, setSnapshot] = useState<RunCatalogSnapshot | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setSaveMessage(null);
    try {
      const data = await fetchRunCatalogSnapshot(run.run_id);
      setSnapshot(data);
      setSelectedPath(data.files[0]?.path ?? null);
    } catch (err) {
      setSnapshot(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [run.run_id]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const selected = snapshot?.files.find((f) => f.path === selectedPath) ?? null;

  async function onSave() {
    if (!snapshot?.save_available) return;
    setSaving(true);
    setSaveMessage(null);
    setError(null);
    try {
      const result = await saveRunCatalog(run.run_id, {
        pipeline_path: snapshot.entry ?? undefined,
        project_root: run.project_root,
      });
      setSaveMessage(`Saved ${result.pipeline_path} and ${result.task_path}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-[#000000b3] p-6"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-labelledby="run-catalog-snapshot-title"
        className="flex h-[min(720px,90vh)] w-[min(960px,100%)] flex-col overflow-hidden rounded-xl border border-[#ffffff1a] bg-[#121316] shadow-[0_24px_64px_rgba(0,0,0,0.55)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-b-[#ffffff12] px-4">
          <p id="run-catalog-snapshot-title" className="font-sans text-[15px] font-medium text-[var(--sf-text-1)]">
            Pipeline snapshot
          </p>
          <button
            type="button"
            className="flex size-8 items-center justify-center rounded-md hover:bg-[#ffffff0a]"
            aria-label="Close"
            onClick={onClose}
          >
            <LuX className="size-4 text-[var(--sf-text-2)]" aria-hidden />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3">
          {loading ? (
            <p className="text-[13px] text-[var(--sf-text-2)]">Loading snapshot…</p>
          ) : null}
          {error ? (
            <p role="alert" className="text-[13px] text-[var(--sf-fail)]">
              {error}
            </p>
          ) : null}
          {saveMessage ? (
            <p className="text-[13px] text-[var(--sf-ok)]">{saveMessage}</p>
          ) : null}
          {snapshot ? (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--sf-text-3)]">
                <span className={MONO}>
                  {snapshot.kind === "revision" && snapshot.catalog_revision
                    ? snapshot.catalog_revision
                    : "inline body"}
                </span>
                {snapshot.entry ? (
                  <span className={MONO} title={snapshot.entry}>
                    entry {snapshot.entry}
                  </span>
                ) : null}
              </div>
              <div className="flex min-h-0 flex-1 gap-3">
                <ul className="flex w-[240px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-r-[#ffffff12] pr-2">
                  {snapshot.files.map((file) => {
                    const active = file.path === selectedPath;
                    const tone = runCatalogDiskStatusTone(file.disk_status);
                    return (
                      <li key={file.path}>
                        <button
                          type="button"
                          className={`flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left ${
                            active ? "bg-[#ffffff12]" : "hover:bg-[#ffffff0a]"
                          }`}
                          onClick={() => setSelectedPath(file.path)}
                        >
                          <span className={`${MONO} truncate text-[12px] text-[var(--sf-text-1)]`}>
                            {file.path}
                          </span>
                          <span className={`text-[11px] ${toneClass(tone)}`}>
                            {runCatalogDiskStatusLabel(file.disk_status)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2 text-[12px] text-[var(--sf-text-3)]">
                    <LuFileText className="size-3.5 shrink-0" aria-hidden />
                    <span className={`${MONO} truncate`}>{selected?.path ?? "Select a file"}</span>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto rounded-lg border border-[#ffffff12] bg-[#0c0d0f] p-3 font-['Geist_Mono',monospace] text-[12px] leading-relaxed text-[#ecedee]">
                    {selected?.content ?? ""}
                  </pre>
                </div>
              </div>
              {snapshot.save_available ? (
                <div className="flex shrink-0 justify-end border-t border-t-[#ffffff12] pt-3">
                  <button
                    type="button"
                    disabled={saving}
                    className="flex h-8 items-center gap-1.5 rounded-lg border border-[#ffffff1a] bg-[#1a1c21] px-3 text-[13px] font-medium text-[#ecedee] hover:bg-[#202228] disabled:opacity-60"
                    onClick={() => void onSave()}
                  >
                    <LuSave className="size-3.5" aria-hidden />
                    {saving ? "Saving…" : "Save as pipeline & task"}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}