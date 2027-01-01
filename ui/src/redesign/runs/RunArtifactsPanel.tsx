import { useEffect, useState } from "react";
import type { RunDetail, StageSnapshot } from "../../api";
import { authorizationHeaders } from "../../api/controlToken";
import {
  ArtifactReader,
  formatByteSize,
  isImageArtifactPath,
} from "../../components/ArtifactReader";
import {
  artifactFileName,
  resolveDiskArtifactPath,
} from "../../components/EnvelopeFields";
import { stageCloneLabel } from "../../workspace/resolveRunWorkspace";
import { apiFetch } from "../../api/apiFetch";

function artifactUrl(runId: string, path: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifact?path=${encodeURIComponent(path)}`;
}

async function fetchArtifactByteSize(runId: string, path: string): Promise<number | null> {
  try {
    const res = await apiFetch(artifactUrl(runId, path), {
      method: "HEAD",
      headers: { ...authorizationHeaders() },
    });
    if (res.ok) {
      const len = res.headers.get("content-length");
      if (len) return Number.parseInt(len, 10);
    }
    const full = await apiFetch(artifactUrl(runId, path), {
      headers: { ...authorizationHeaders() },
    });
    if (!full.ok) return null;
    if (isImageArtifactPath(path)) {
      const blob = await full.blob();
      return blob.size;
    }
    const text = await full.text();
    return new TextEncoder().encode(text).length;
  } catch {
    return null;
  }
}

function useArtifactSizes(runId: string, paths: string[]): Record<string, number | null> {
  const [sizes, setSizes] = useState<Record<string, number | null>>({});

  useEffect(() => {
    let cancelled = false;
    setSizes({});
    for (const path of paths) {
      void fetchArtifactByteSize(runId, path).then((bytes) => {
        if (cancelled) return;
        setSizes((prev) => ({ ...prev, [path]: bytes }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [runId, paths.join("|")]);

  return sizes;
}

/**
 * Pick the selected path for the Artifacts panel. A given path the stage does not
 * list is returned as `unlisted` and opened as given: only the Host knows whether
 * it can serve it.
 */
export function resolveArtifactsPanelSelection(
  diskPaths: readonly string[],
  initialPath?: string | null,
  currentSelected?: string | null,
): { selected: string | null; unlisted: string | null } {
  if (initialPath != null && initialPath !== "") {
    // A `stages/…` path names one file, so another stage's file of the same name is not it.
    const resolved = diskPaths.includes(initialPath)
      ? initialPath
      : initialPath.startsWith("stages/")
        ? null
        : resolveDiskArtifactPath(initialPath, diskPaths);
    return resolved
      ? { selected: resolved, unlisted: null }
      : { selected: initialPath, unlisted: initialPath };
  }
  if (currentSelected && diskPaths.includes(currentSelected)) {
    return { selected: currentSelected, unlisted: null };
  }
  return { selected: diskPaths[0] ?? null, unlisted: null };
}

/** Console link for a published artifact; names the run's project unless it is the workspace. */
export function publishedArtifactHref(key: string, projectRoot?: string): string {
  const base = `#/artifacts/${key}`;
  if (projectRoot === undefined || projectRoot === "" || projectRoot === "workspace") return base;
  return `${base}?${new URLSearchParams({ project_root: projectRoot })}`;
}

function PublishedList({
  label,
  projectRoot,
  published,
}: {
  label: string;
  projectRoot?: string | undefined;
  published: NonNullable<StageSnapshot["published_artifacts"]>;
}) {
  return (
    <div className="px-6 py-4" data-testid="run-published-artifacts">
      <h3 className="pb-2 text-[11px] uppercase tracking-[0.88px] text-[#8b8f98]">
        Published artifacts · {label}
      </h3>
      <ul className="flex flex-col gap-1">
        {published.map((item) => (
          <li key={`${item.key}@${item.version}`}>
            <a
              className="flex items-baseline gap-3 py-1 text-[13px] text-[var(--sf-text-1)] hover:underline"
              href={publishedArtifactHref(item.key, projectRoot)}
            >
              <span>{item.title}</span>
              <span className="font-['Geist_Mono',monospace] text-[11px] text-[#8b8f98]">
                {item.kind} · v{item.version}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RunArtifactsPanel({
  runId,
  run,
  stage,
  initialPath,
  readOnly,
}: {
  runId: string;
  run: RunDetail;
  /** Null when a linked file belongs to no stage that has started. */
  stage: StageSnapshot | null;
  initialPath?: string | null;
  readOnly?: boolean;
}) {
  const diskPaths = stage?.artifacts ?? [];
  const { unlisted } = resolveArtifactsPanelSelection(diskPaths, initialPath);
  const paths = unlisted ? [...diskPaths, unlisted] : diskPaths;
  const sizes = useArtifactSizes(runId, paths);
  const [selected, setSelected] = useState<string | null>(
    () => resolveArtifactsPanelSelection(diskPaths, initialPath).selected,
  );

  useEffect(() => {
    setSelected(resolveArtifactsPanelSelection(diskPaths, initialPath, selected).selected);
  }, [stage?.stage_id, diskPaths.join("|"), initialPath]);

  const label = stage ? stageCloneLabel(run, stage.stage_id) : "this run";
  const published = stage?.published_artifacts ?? [];

  if (paths.length === 0 && published.length > 0) {
    return <PublishedList label={label} projectRoot={run.project_root} published={published} />;
  }

  if (paths.length === 0) {
    return (
      <p className="px-6 py-4 text-[13px] text-[var(--sf-text-2)]">
        No artifacts for {label}.
      </p>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 bg-[var(--sf-ground)]">
      <div className="flex w-[280px] shrink-0 flex-col border-r border-r-[#ffffff12] py-2">
        <h3 className="px-3 pb-2 text-[11px] uppercase tracking-[0.88px] text-[#8b8f98]">
          Artifacts · {label}
        </h3>
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {paths.map((path) => {
            const active = selected === path;
            const bytes = sizes[path];
            return (
              <li key={path}>
                <button
                  type="button"
                  className={`flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left ${
                    active
                      ? "border-l-2 border-l-[#6ca6ff] bg-[#16171b] text-[var(--sf-text-1)]"
                      : "border-l-2 border-l-transparent text-[var(--sf-text-2)] hover:bg-[#ffffff08]"
                  }`}
                  onClick={() => setSelected(path)}
                >
                  <span className="font-['Geist_Mono',monospace] text-xs leading-[1.33]">
                    {artifactFileName(path)}
                  </span>
                  <span className="font-['Geist_Mono',monospace] text-[11px] text-[#8b8f98]">
                    {bytes === undefined ? "…" : bytes === null ? "—" : formatByteSize(bytes)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {published.length > 0 ? (
          <div className="border-t border-t-[#ffffff12]">
            <PublishedList label={label} projectRoot={run.project_root} published={published} />
          </div>
        ) : null}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selected ? (
          <ArtifactReader
            variant="redesign"
            runId={runId}
            path={selected}
            readOnly={readOnly}
          />
        ) : (
          <p className="px-4 py-3 text-[13px] text-[var(--sf-text-3)]">
            Select an artifact.
          </p>
        )}
      </div>
    </div>
  );
}
