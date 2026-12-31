import path from "node:path";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import { findCatalogPathById } from "../runtime/triggerCatalog.js";
import type { RunStore } from "../runstore/port.js";
import { getCatalogScanPaths } from "./browseCatalog.js";
import { catalogPolicy } from "./catalogPolicy.js";
import { freeStageFilename } from "./createStage.js";
import { freePackageDirectory } from "./draftPackage.js";
import { nameInUse } from "./nameInUse.js";
import { catalogContextFromStageflow } from "./resolveCatalogContext.js";

/** True when this Host picks the folder and file names of what a user creates (`createHost({ fileChoice: false })`). */
export function hostPlacesFiles(store: RunStore): boolean {
  return catalogPolicy(store)?.hostPlacesFiles === true;
}

export type Placement = { ok: true; body: unknown } | { ok: false; status: 409; error: string };

type Body = Record<string, unknown>;

function record(value: unknown): Body | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Body) : undefined;
}

function blank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

/** An id that is safe to use as one path segment. */
function segment(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ? value : undefined;
}

async function scanPaths(projectRoot: string) {
  return getCatalogScanPaths(catalogContextFromStageflow(await resolveStageflowContext(projectRoot)));
}

/** `fallback` when the manifest already scans it, else the first folder the manifest names for this kind. */
export async function kindDirectory(projectRoot: string, kind: "tasks" | "triggers", fallback: string): Promise<string> {
  const context = await resolveStageflowContext(projectRoot);
  const listed: readonly string[] =
    (context.manifestStatus === "ok" ? context.manifest?.manifest.catalog[kind] : undefined) ?? [];
  const folders = listed.map((entry) => entry.replace(/^\.\//, "").replace(/\/+$/, "")).filter((entry) => !/[*?]/.test(entry));
  if (folders.length === 0 || folders.includes(".") || folders.includes("") || folders.includes(fallback)) return fallback;
  return folders[0]!;
}

export type PlaceBody = (projectRoot: string, body: unknown) => Promise<Placement>;

/** `body` as given, or with what it leaves out filled in when this Host picks folders and file names. */
export async function placed(store: RunStore, projectRoot: string, body: unknown, place: PlaceBody): Promise<Placement> {
  return hostPlacesFiles(store) ? place(projectRoot, body) : { ok: true, body };
}

export async function placeTask(projectRoot: string, body: unknown): Promise<Placement> {
  const input = record(body);
  if (!input || !blank(input.directory)) return { ok: true, body };
  return { ok: true, body: { ...input, directory: await kindDirectory(projectRoot, "tasks", "tasks") } };
}

export async function placeTrigger(projectRoot: string, body: unknown): Promise<Placement> {
  const input = record(body);
  if (!input || !blank(input.directory)) return { ok: true, body };
  return { ok: true, body: { ...input, directory: await kindDirectory(projectRoot, "triggers", "triggers") } };
}

/** A stage goes beside pipelines at the project root, which is where a pipeline's default `uses` looks. */
export async function placeStage(projectRoot: string, body: unknown): Promise<Placement> {
  const input = record(body);
  if (!input) return { ok: true, body };
  const directory = blank(input.pipeline_directory) ? "." : String(input.pipeline_directory);
  const id = segment(input.id);
  const filename = blank(input.filename) && id ? await freeStageFilename(path.resolve(projectRoot, directory), id) : input.filename;
  return { ok: true, body: { ...input, pipeline_directory: directory, filename } };
}

export async function placePipeline(projectRoot: string, body: unknown): Promise<Placement> {
  const input = record(body);
  if (!input || !blank(input.directory)) return { ok: true, body };
  return { ok: true, body: { ...input, directory: "." } };
}

/** Where the draft package `id` goes. `create` refuses a name in use; `overwrite` finds the saved one. */
export async function placeDraftPackage(
  projectRoot: string,
  id: string,
  mode: "create" | "overwrite",
): Promise<{ ok: true; directory: string; pipelineFilename?: string } | { ok: false; status: 409; error: string }> {
  const paths = await scanPaths(projectRoot);
  const saved = paths ? await findCatalogPathById(paths.pipelinePaths, id) : undefined;
  if (saved !== undefined && saved !== null) {
    if (mode === "create") return { ok: false, status: 409, error: nameInUse("Pipeline", id) };
    const relative = path.relative(projectRoot, saved).replace(/\\/g, "/");
    return { ok: true, directory: path.posix.dirname(relative), pipelineFilename: path.posix.basename(relative) };
  }
  return { ok: true, directory: await freePackageDirectory(projectRoot, segment(id) ?? "untitled") };
}

/** `placeDraftPackage` for a request body that carries `draft` and may leave out `directory`. */
export async function placeDraftBody(projectRoot: string, body: unknown, mode: "create" | "overwrite"): Promise<Placement> {
  const input = record(body);
  if (!input || !blank(input.directory)) return { ok: true, body };
  const id = record(record(input.draft)?.pipeline)?.id;
  if (typeof id !== "string" || id.trim() === "") return { ok: true, body };
  const placed = await placeDraftPackage(projectRoot, id.trim(), mode);
  if (!placed.ok) return placed;
  return {
    ok: true,
    body: {
      ...input,
      directory: placed.directory,
      ...(placed.pipelineFilename !== undefined && blank(input.pipelineFilename)
        ? { pipelineFilename: placed.pipelineFilename }
        : {}),
    },
  };
}
