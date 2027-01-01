import { isConfinedOwner, workshopRoots } from "../owner/context.js";
import { mayUseWorkshopRoot } from "./access.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  loadDraftPackage,
  parseDraftPackageBody,
  type DraftPackage,
} from "../config/draftPackage.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { workshopAwait } from "./workshopEffect.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { openDrafts, type Drafts, type DraftsSource } from "../drafts/drafts.js";

export type WorkshopBuildRecord = {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  draft: DraftPackage;
  projectRoot: string | null;
  relativePath: string | null;
};

export type WorkshopBuildSummary = {
  id: string;
  createdAt: string;
  updatedAt: string;
  projectRoot: string | null;
  relativePath: string | null;
};

export type WorkshopBuildCreateInput = {
  draft: DraftPackage;
  id?: string;
  now?: Date;
  projectRoot?: string | null;
  relativePath?: string | null;
};

export type WorkshopBuildUpdate = {
  draft?: DraftPackage;
  projectRoot?: string | null;
  relativePath?: string | null;
};

export type WorkshopBuildStoreErrorCode = "workshop_build_not_found" | "project_root_not_owned";

export class WorkshopBuildStoreError extends Error {
  declare readonly _tag: "WorkshopBuildStoreError";
  readonly code: WorkshopBuildStoreErrorCode;
  readonly buildId?: string;

  constructor(
    message: string,
    code: WorkshopBuildStoreErrorCode,
    buildId?: string,
  ) {
    super(message);
    this.name = "WorkshopBuildStoreError";
    this.code = code;
    if (buildId !== undefined) this.buildId = buildId;
  }
}

defineErrorTag(WorkshopBuildStoreError, "WorkshopBuildStoreError");

export function resolveWorkshopBuildStoreRoot(): string {
  return globalStageflowHome();
}

export function workshopBuildsDir(storeRoot: string): string {
  return path.join(storeRoot, "workshop", "builds");
}

export function workshopBuildFilePath(
  storeRoot: string,
  buildId: string,
): string {
  return path.join(workshopBuildsDir(storeRoot), `${guardBuildId(buildId)}.json`);
}

export class InvalidWorkshopBuildIdError extends Error {}

function guardBuildId(buildId: string): string {
  const trimmed = buildId.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed === "."
  ) {
    throw new InvalidWorkshopBuildIdError(`invalid workshop build id: ${buildId}`);
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeTie(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseTieField(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  return normalizeTie(value);
}

function parseStoredDraft(value: unknown): DraftPackage | null {
  const parsed = parseDraftPackageBody(value);
  if ("ok" in parsed) return null;
  return parsed;
}

export function parseWorkshopBuildRecord(
  value: unknown,
): WorkshopBuildRecord | null {
  if (!isPlainObject(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.createdAt !== "string" || !value.createdAt) return null;
  if (typeof value.updatedAt !== "string" || !value.updatedAt) return null;
  const draft = parseStoredDraft(value.draft);
  if (!draft) return null;
  const projectRoot = parseTieField(value.projectRoot);
  if (projectRoot === undefined) return null;
  const relativePath = parseTieField(value.relativePath);
  if (relativePath === undefined) return null;

  return {
    version: 1,
    id: value.id,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    draft,
    projectRoot,
    relativePath,
  };
}

async function writeBuild(drafts: Drafts, record: WorkshopBuildRecord): Promise<void> {
  await drafts.store.put(drafts.hostOwner, "workshop_build", record.id, {
    version: 1,
    id: record.id,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    draft: record.draft,
    projectRoot: record.projectRoot,
    relativePath: record.relativePath,
  });
}

function assertMayTie(projectRoot: string | null): void {
  if (mayUseWorkshopRoot(projectRoot)) return;
  throw new WorkshopBuildStoreError("A build needs a project root this owner owns", "project_root_not_owned");
}

export async function readWorkshopBuild(
  source: DraftsSource,
  buildId: string,
): Promise<WorkshopBuildRecord | null> {
  let id: string;
  try {
    id = guardBuildId(buildId);
  } catch {
    return null;
  }
  const drafts = openDrafts(source);
  const parsed = parseWorkshopBuildRecord(await drafts.store.get(drafts.hostOwner, "workshop_build", id));
  if (!parsed || parsed.id !== id || !mayUseWorkshopRoot(parsed.projectRoot)) return null;
  return parsed;
}

export async function createWorkshopBuild(
  source: DraftsSource,
  input: WorkshopBuildCreateInput,
): Promise<WorkshopBuildRecord> {
  const draft = parseStoredDraft(input.draft);
  if (!draft) {
    throw new Error("draft.pipeline is required");
  }
  const id = input.id?.trim() || randomUUID();
  guardBuildId(id);
  const drafts = openDrafts(source);
  return drafts.exclusive(`workshop_build\n${id}`, async () => {
    // For an owner held to its roots a build it cannot see is still there, and is not written over.
    if (
      (await readWorkshopBuild(drafts, id)) ||
      (isConfinedOwner() && (await drafts.store.get(drafts.hostOwner, "workshop_build", id)))
    ) {
      throw new Error(`workshop build already exists: ${id}`);
    }
    const now = (input.now ?? new Date()).toISOString();
    const record: WorkshopBuildRecord = {
      version: 1,
      id,
      createdAt: now,
      updatedAt: now,
      draft,
      projectRoot: normalizeTie(input.projectRoot) ?? (isConfinedOwner() ? (workshopRoots().tie ?? null) : null),
      relativePath: normalizeTie(input.relativePath),
    };
    assertMayTie(record.projectRoot);
    await writeBuild(drafts, record);
    return record;
  });
}

export async function getWorkshopBuild(
  source: DraftsSource,
  buildId: string,
): Promise<WorkshopBuildRecord> {
  const record = await readWorkshopBuild(source, buildId);
  if (!record) {
    throw new WorkshopBuildStoreError(
      `workshop_build_not_found: ${buildId}`,
      "workshop_build_not_found",
      buildId,
    );
  }
  return record;
}

async function listWorkshopBuildRecords(source: DraftsSource): Promise<WorkshopBuildRecord[]> {
  const drafts = openDrafts(source);
  const records: WorkshopBuildRecord[] = [];
  for (const row of await drafts.store.list(drafts.hostOwner, "workshop_build")) {
    const record = parseWorkshopBuildRecord(row);
    if (!record || !mayUseWorkshopRoot(record.projectRoot)) continue;
    records.push(record);
  }
  records.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) {
      return a.updatedAt < b.updatedAt ? 1 : -1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return records;
}

export async function listWorkshopBuilds(source: DraftsSource): Promise<WorkshopBuildSummary[]> {
  return (await listWorkshopBuildRecords(source)).map((record) => ({
    id: record.id,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    projectRoot: record.projectRoot,
    relativePath: record.relativePath,
  }));
}

export type WorkshopPickerCatalogPipeline = {
  project_root: string;
  path: string;
  id: string;
};

export function resolvePickerCatalogPipelines(
  items: readonly WorkshopPickerCatalogPipeline[],
  roots: readonly { project_root: string; path: string }[],
): WorkshopPickerCatalogPipeline[] {
  const byWire = new Map(roots.map((root) => [root.project_root, root.path]));
  return items.map((item) => {
    const resolved = byWire.get(item.project_root);
    return resolved ? { ...item, project_root: resolved } : item;
  });
}

export type WorkshopPickerRow = {
  id: string | null;
  name: string;
  projectRoot: string | null;
  relativePath: string | null;
  /** True when this row's pipeline path appears in the catalog scan (Tasks/Pipelines lists). */
  catalogListed?: boolean;
};

export type FocusUnboundWorkshopBuildInput = {
  projectRoot: string;
  relativePath: string;
};

export type FocusUnboundWorkshopBuildResult =
  | { ok: true; created: boolean; build: WorkshopBuildRecord }
  | { ok: false; status: 400 | 404; error: string };

function normalizeProjectRoot(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return trimmed.replace(/\\/g, "/");
}

function normalizeRelativePath(value: string | null | undefined): string | null {
  if (value == null) return null;
  let trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  while (trimmed.startsWith("./")) trimmed = trimmed.slice(2);
  return trimmed || null;
}

function tieKey(
  projectRoot: string | null,
  relativePath: string | null,
): string | null {
  if (!projectRoot || !relativePath) return null;
  return `${projectRoot}\0${relativePath}`;
}

function pickerName(id: string | null | undefined): string {
  const trimmed = id?.trim() ?? "";
  return trimmed ? trimmed : "Untitled";
}

async function findTiedBuild(
  source: DraftsSource,
  projectRoot: string,
  relativePath: string,
): Promise<WorkshopBuildRecord | null> {
  const key = tieKey(projectRoot, relativePath);
  if (!key) return null;
  for (const record of await listWorkshopBuildRecords(source)) {
    const recordKey = tieKey(
      normalizeProjectRoot(record.projectRoot),
      normalizeRelativePath(record.relativePath),
    );
    if (recordKey === key) return record;
  }
  return null;
}

export async function listWorkshopPickerRows(
  source: DraftsSource,
  pipelines: ReadonlyArray<WorkshopPickerCatalogPipeline>,
  roots: readonly { project_root: string; path: string }[] = [],
): Promise<WorkshopPickerRow[]> {
  const byWire = new Map(roots.map((root) => [root.project_root, root.path]));
  const canonicalRoot = (value: string | null | undefined): string | null => {
    const normalized = normalizeProjectRoot(value);
    if (!normalized) return null;
    return byWire.get(normalized) ?? normalized;
  };
  const rows: WorkshopPickerRow[] = [];
  const tied = new Set<string>();
  for (const record of await listWorkshopBuildRecords(source)) {
    const projectRoot = canonicalRoot(record.projectRoot);
    const key = tieKey(
      projectRoot,
      normalizeRelativePath(record.relativePath),
    );
    if (key) tied.add(key);
    rows.push({
      id: record.id,
      name: pickerName(record.draft.pipeline.id),
      projectRoot,
      relativePath: record.relativePath,
    });
  }
  for (const pipeline of pipelines) {
    const projectRoot = canonicalRoot(pipeline.project_root);
    const relativePath = normalizeRelativePath(pipeline.path);
    if (!projectRoot || !relativePath) continue;
    const key = tieKey(projectRoot, relativePath);
    if (key && tied.has(key)) continue;
    rows.push({
      id: null,
      name: pickerName(pipeline.id),
      projectRoot,
      relativePath,
    });
  }
  return rows;
}

export function focusUnboundWorkshopBuild(
  source: DraftsSource,
  input: FocusUnboundWorkshopBuildInput,
): Promise<FocusUnboundWorkshopBuildResult> {
  return workshopAwait(() => focusUnboundWorkshopBuildWork(source, input));
}

async function focusUnboundWorkshopBuildWork(
  source: DraftsSource,
  input: FocusUnboundWorkshopBuildInput,
): Promise<FocusUnboundWorkshopBuildResult> {
  const projectRoot = normalizeProjectRoot(input.projectRoot);
  const relativePath = normalizeRelativePath(input.relativePath);
  if (!projectRoot || !relativePath) {
    return {
      ok: false,
      status: 400,
      error: "project root and path are required",
    };
  }
  const existing = await findTiedBuild(source, projectRoot, relativePath);
  if (existing) {
    return { ok: true, created: false, build: existing };
  }

  const loaded = await loadDraftPackage(projectRoot, relativePath);
  if (!loaded.ok) {
    return { ok: false, status: loaded.status, error: loaded.error };
  }

  const again = await findTiedBuild(source, projectRoot, relativePath);
  if (again) {
    return { ok: true, created: false, build: again };
  }

  const build = await createWorkshopBuild(source, {
    draft: loaded.draft,
    projectRoot,
    relativePath,
  });
  return { ok: true, created: true, build };
}

export async function updateWorkshopBuild(
  source: DraftsSource,
  buildId: string,
  patch: WorkshopBuildUpdate,
  options?: { now?: Date },
): Promise<WorkshopBuildRecord> {
  const drafts = openDrafts(source);
  return drafts.exclusive(`workshop_build\n${buildId.trim()}`, async () => {
  const record = await getWorkshopBuild(drafts, buildId);
  let draft = record.draft;
  if (patch.draft !== undefined) {
    const parsed = parseStoredDraft(patch.draft);
    if (!parsed) {
      throw new Error("draft.pipeline is required");
    }
    draft = parsed;
  }
  const next: WorkshopBuildRecord = {
    ...record,
    id: record.id,
    version: 1,
    updatedAt: (options?.now ?? new Date()).toISOString(),
    draft,
    projectRoot:
      patch.projectRoot === undefined
        ? record.projectRoot
        : normalizeTie(patch.projectRoot),
    relativePath:
      patch.relativePath === undefined
        ? record.relativePath
        : normalizeTie(patch.relativePath),
  };
  assertMayTie(next.projectRoot);
  await writeBuild(drafts, next);
  return next;
  });
}
