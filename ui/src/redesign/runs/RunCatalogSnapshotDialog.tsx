import { itemName, useFileChoice } from "../../hostPlaces";
import { useEffect, useState } from "react";
import { LuFileText, LuSave } from "react-icons/lu";
import {
  fetchRunCatalogSnapshot,
  saveRunCatalog,
  type RunCatalogSnapshot,
  type RunDetail,
  type SaveRunCatalogResult,
} from "../../api";
import { BTN_PRIMARY, DialogShell, INPUT, LABEL, MONO } from "../evals/datasets/DialogShell";
import {
  runCatalogDiskStatusLabel,
  runCatalogDiskStatusTone,
} from "./runCatalogSnapshotLabels";
import { useMay } from "../../access";

function toneClass(tone: "ok" | "warn" | "muted"): string {
  if (tone === "ok") return "text-[var(--sf-ok)]";
  if (tone === "warn") return "text-[var(--sf-needs)]";
  return "text-[var(--sf-text-3)]";
}

/** Mount it per run (`key={run.run_id}`): a late response must not land on another run. */
export function RunCatalogSnapshotDialog({ run, onClose }: { run: RunDetail; onClose: () => void }) {
  const fileChoice = useFileChoice();
  const mayDrive = useMay("drive");
  const [snapshot, setSnapshot] = useState<RunCatalogSnapshot | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pipelinePath, setPipelinePath] = useState("");
  const [taskPath, setTaskPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SaveRunCatalogResult | null>(null);

  useEffect(() => {
    let stale = false;
    fetchRunCatalogSnapshot(run.run_id).then(
      (data) => {
        if (stale) return;
        setSnapshot(data);
        setSelectedPath(data.entry ?? data.files[0]?.path ?? null);
        setPipelinePath(data.default_save_paths?.pipeline_path ?? "");
        setTaskPath(data.default_save_paths?.task_path ?? "");
      },
      (err: unknown) => {
        if (!stale) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      stale = true;
    };
  }, [run.run_id]);

  const selected = snapshot?.files.find((f) => f.path === selectedPath) ?? null;

  async function onSave() {
    setSaving(true);
    setError(null);
    try {
      setSaved(await saveRunCatalog(run.run_id, fileChoice ? { pipeline_path: pipelinePath, task_path: taskPath } : {}));
      setSnapshot(await fetchRunCatalogSnapshot(run.run_id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogShell title="Pipeline snapshot" subtitle="The files this run used" width="w-[960px]" onClose={onClose}>
      {!snapshot && !error ? <p className="text-[13px] text-[var(--sf-text-2)]">Loading snapshot…</p> : null}
      {error ? (
        <p role="alert" className="text-[13px] text-[var(--sf-fail)]">
          {error}
        </p>
      ) : null}
      {snapshot ? (
        <>
          <p className={`${MONO} break-all text-xs text-[var(--sf-text-3)]`}>
            {snapshot.catalog_revision ?? "inline body"}
          </p>
          <div className="flex h-[360px] shrink-0 gap-3">
            <ul className="flex w-[240px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-r-[var(--sf-hairline)] pr-2">
              {snapshot.files.map((file) => (
                <li key={file.path}>
                  <button
                    type="button"
                    aria-pressed={file.path === selectedPath}
                    className={`flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left ${
                      file.path === selectedPath ? "bg-[var(--sf-raised)]" : "hover:bg-[var(--sf-raised)]"
                    }`}
                    onClick={() => setSelectedPath(file.path)}
                  >
                    <span className={`${MONO} break-all text-[12px] text-[var(--sf-text-1)]`}>{fileChoice ? file.path : itemName(file.path)}</span>
                    <span className={`text-[11px] ${toneClass(runCatalogDiskStatusTone(file.disk_status))}`}>
                      {runCatalogDiskStatusLabel(file.disk_status)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
              <div className="flex items-center gap-2 text-[12px] text-[var(--sf-text-3)]">
                <LuFileText className="size-3.5 shrink-0" aria-hidden />
                <span className={`${MONO} truncate`}>{selected ? (fileChoice ? selected.path : "") : "Select a file"}</span>
              </div>
              <pre
                className={`${MONO} min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-ground)] p-3 text-[12px] leading-relaxed text-[var(--sf-text-1)]`}
              >
                {selected?.content ?? ""}
              </pre>
            </div>
          </div>
          {saved ? (
            <div role="status" className="flex flex-col gap-1 text-[13px]">
              <p className="break-all text-[var(--sf-ok)]">
                {fileChoice ? `Saved ${saved.pipeline_path} and ${saved.task_path} in ${saved.project_root}` : "Saved"}
              </p>
              {saved.warnings.map((warning) => (
                <p key={warning} className="text-[var(--sf-needs)]">
                  {warning}
                </p>
              ))}
            </div>
          ) : snapshot.save_available ? (
            <form
              className="flex flex-col gap-3 border-t border-t-[var(--sf-hairline)] pt-3"
              onSubmit={(e) => {
                e.preventDefault();
                void onSave();
              }}
            >
              {fileChoice ? (
                <>
                  <label className="flex flex-col gap-1">
                    <span className={LABEL}>Pipeline file</span>
                    <input className={`${INPUT} ${MONO}`} value={pipelinePath} onChange={(e) => setPipelinePath(e.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className={LABEL}>Task file</span>
                    <input className={`${INPUT} ${MONO}`} value={taskPath} onChange={(e) => setTaskPath(e.target.value)} />
                  </label>
                </>
              ) : null}
              {mayDrive ? (
                <button type="submit" disabled={saving} className={`${BTN_PRIMARY} self-end`}>
                  <LuSave className="size-3.5" aria-hidden />
                  {saving ? "Saving…" : "Save as pipeline & task"}
                </button>
              ) : null}
            </form>
          ) : null}
        </>
      ) : null}
    </DialogShell>
  );
}
