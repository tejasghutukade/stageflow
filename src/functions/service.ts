import { nameInUse } from "../config/nameInUse.js";
import { escapesConfinedRoot } from "../agents/projectRoot.js";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  attachmentIssuesFromFiles,
  detectOnDiskFormatFromRevisionText,
  findFunctionUsages,
  FUNCTION_CONTRACT_VERSION,
  functionCatalogConflictIssues,
  functionDefinitionSuffixes,
  functionFilePath,
  functionOnDiskFormatFromFileName,
  functionSourceHash,
  groupFunctionDefinitionFiles,
  listFunctionDefinitionFileEntries,
  hashText,
  parseFunctionDefinition,
  parseFunctionFile,
  resolveFunctionDefinitionPaths,
  resolveFunctionDefinitionPathsSync,
  sameFunctionDefinition,
  serializeFunctionDefinitionForFormat,
  type FunctionDefinition,
  type FunctionIssue,
  type FunctionKind,
  type FunctionOnDiskFormat,
  type FunctionUsage,
  type FunctionUse,
} from "../config/loadFunction.js";
import { writeFileAtomic } from "../config/atomicWrite.js";
import { functionAwait } from "./functionEffect.js";
import { agentProjectKey } from "../agents/store.js";
import type {
  FunctionDefinitionRow,
  FunctionPin,
  FunctionRevision,
  FunctionRevisionMeta,
  FunctionRevisionSource,
  FunctionStorePort,
} from "./storePort.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { getRequestOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type FunctionActor = { source: FunctionRevisionSource; author?: string | null };

export type FunctionErrorCode =
  | "function.invalid"
  | "function.not_found"
  | "function.exists"
  | "function.conflict"
  | "function.kind_immutable"
  | "function.id_immutable"
  | "function.in_use"
  | "function.catalog_unreadable"
  | "function.revision_not_found";

const STATUS: Partial<Record<FunctionErrorCode, number>> = {
  "function.invalid": 422,
  "function.kind_immutable": 422,
  "function.id_immutable": 422,
  "function.not_found": 404,
  "function.revision_not_found": 404,
  "function.exists": 409,
  "function.conflict": 409,
  "function.in_use": 409,
  "function.catalog_unreadable": 409,
};

export class FunctionError extends Error {
  declare readonly _tag: "FunctionError";
  readonly issues: FunctionIssue[];
  readonly currentRevision?: number;
  readonly usages?: FunctionUsage[];

  constructor(
    readonly code: FunctionErrorCode,
    message?: string,
    options: { issues?: FunctionIssue[]; currentRevision?: number; usages?: FunctionUsage[] } = {},
  ) {
    super(message ?? code);
    this.name = "FunctionError";
    this.issues = options.issues ?? [];
    if (options.currentRevision !== undefined) this.currentRevision = options.currentRevision;
    if (options.usages !== undefined) this.usages = options.usages;
  }

  get httpStatus(): number {
    return STATUS[this.code] ?? 400;
  }
}

defineErrorTag(FunctionError, "FunctionError");

export function isFunctionError(error: unknown): error is FunctionError {
  return error instanceof FunctionError;
}

export type FunctionSummary = {
  id: string;
  name: string | null;
  description: string | null;
  kind: FunctionKind | null;
  revision: number;
  issues: FunctionIssue[];
  updatedAt: string;
};

export type FunctionDetail = {
  id: string;
  name: string | null;
  description: string | null;
  kind: FunctionKind | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  issues: FunctionIssue[];
  definition: FunctionDefinition | null;
  yaml: string | null;
  sourceHash: string | null;
  contractVersion: number | null;
  path: string | null;
  format: FunctionOnDiskFormat | null;
};

export class FunctionService {
  readonly store: FunctionStorePort;
  private readonly fixedOwner: OwnerScope | undefined;
  private readonly now: () => Date;
  private readonly tails = new Map<string, Promise<unknown>>();

  /**
   * What an owner may do with a project root's function files (`OwnerRoots.access`). `owner`: read and write.
   * `reader` (a shared catalog root): its functions are read into this owner's store and run as catalog content,
   * but never written. `none`: nothing. Absent: every root is the caller's.
   */
  readonly rootAccess: ((owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">) | undefined;
  private readonly ownerSource: (() => OwnerScope) | undefined;
  /** Agents that use a function, when agent definitions are kept in a store rather than in files. */
  private agentUsages: ((projectRoot: string, functionId: string) => Promise<FunctionUsage[]>) | undefined;
  /**
   * Where definitions live: `files` (each function's file is the truth) or `store` (the store's current revision is,
   * and the project's `functions/` files are a copy the service writes from it on every sync).
   */
  readonly definitionSource: "files" | "store";

  constructor(options: {
    store: FunctionStorePort;
    /** The owner every call acts for, whatever request or run it serves. */
    owner?: OwnerScope;
    /** The owner each call acts for, asked on every call. Ignored when `owner` is given. */
    ownerSource?: () => OwnerScope;
    now?: () => Date;
    rootAccess?: (owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">;
    /**
     * `store`: the store's current revision is each function's definition. Every sync first writes each stored
     * function's file from its current revision (a missing, edited or second-format file is replaced) and removes
     * the files of deleted functions, so the readers of `functions/` see the store and a fresh disk gets its files
     * back. A file for an id the store has never had is imported once. The root must be writable, not durable.
     * Default `files`: the files are the truth, as on a local Host.
     */
    definitionSource?: "files" | "store";
  }) {
    this.store = options.store;
    this.definitionSource = options.definitionSource ?? "files";
    this.fixedOwner = options.owner;
    this.ownerSource = options.ownerSource;
    this.rootAccess = options.rootAccess;
    this.now = options.now ?? (() => new Date());
  }

  /** The owner given at construction, else the owner of the request or run this call serves. */
  get owner(): OwnerScope {
    return this.fixedOwner ?? this.ownerSource?.() ?? getRequestOwner();
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private exclusive<T>(projectRoot: string, work: () => Promise<T>): Promise<T> {
    const key = path.resolve(projectRoot);
    const previous = this.tails.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    this.tails.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return functionAwait(() => run);
  }

  /** Refuses a functions folder or file that a link takes out of the root of an owner held to it. */
  private guardPath(projectRoot: string, target: string): void {
    if (escapesConfinedRoot(projectRoot, target)) {
      throw new FunctionError("function.not_found", "This function file is outside the project root");
    }
  }

  /** Refuses a write to a root this owner does not own: another owner's, or a shared catalog root. */
  private async guardWrite(projectRoot: string): Promise<void> {
    this.guardPath(projectRoot, path.join(projectRoot, "functions"));
    if (this.rootAccess && (await this.rootAccess(this.owner, projectRoot)) !== "owner") {
      throw new FunctionError("function.not_found", "Functions in this project root cannot be changed by this owner");
    }
  }

  private async sync(projectRoot: string): Promise<void> {
    const access = this.rootAccess ? await this.rootAccess(this.owner, projectRoot) : "owner";
    if (access === "none") {
      // Another owner's root reads as empty-handed: nothing in it exists for this owner.
      throw new FunctionError("function.not_found", "This project root belongs to another owner");
    }
    this.guardPath(projectRoot, path.join(projectRoot, "functions"));
    const projectKey = agentProjectKey(projectRoot);
    // With the store as the truth, an owned root's files are first made to match it. A shared catalog root is read
    // as it is: its files are catalog content, not this owner's to write.
    const storeIsTruth = this.definitionSource === "store" && access === "owner";
    if (storeIsTruth) await this.writeFilesFromStore(projectRoot, projectKey);
    const directory = path.join(projectRoot, "functions");
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      names = [];
    }
    names = names.filter((name) => !escapesConfinedRoot(projectRoot, path.join(directory, name)));
    const groups = groupFunctionDefinitionFiles(names);
    const seen = new Set(groups.keys());
    for (const [functionId, files] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      if (files.length > 1) {
        const conflictHash = hashText(
          (
            await Promise.all(
              files
                .map((file) => file.name)
                .sort()
                .map(async (name) => readFile(path.join(directory, name), "utf8")),
            )
          ).join("\0"),
        );
        const row = await this.store.getDefinition(this.owner, projectKey, functionId);
        const issues = functionCatalogConflictIssues(functionId, files);
        if (row && row.fileHash === conflictHash && !row.deleted && row.issues.length > 0) continue;
        await this.recordConflict(projectKey, functionId, conflictHash, issues, row);
        continue;
      }
      const file = files[0]!;
      const text = await readFile(path.join(directory, file.name), "utf8");
      const fileHash = hashText(text);
      const row = await this.store.getDefinition(this.owner, projectKey, functionId);
      if (row && row.fileHash === fileHash && !row.deleted && row.issues.length === 0) continue;
      await this.applyFile(projectKey, functionId, text, fileHash, row, file.name);
    }
    // With the store as the truth, a file that could not be written back archives nothing.
    if (storeIsTruth) return;
    for (const row of await this.store.listDefinitions(this.owner, projectKey)) {
      if (!seen.has(row.functionId) && !row.deleted) {
        await this.store.updateDefinitionState(this.owner, projectKey, row.functionId, { deleted: true, fileHash: null, issues: [] }, this.iso());
      }
    }
  }

  /**
   * Store mode: write each stored function's file from its current revision, replacing a missing, edited or
   * second-format file, and remove the files of deleted functions. A write that fails (a read-only root) is logged;
   * the store keeps the definition either way.
   */
  private async writeFilesFromStore(projectRoot: string, projectKey: string): Promise<void> {
    for (const row of await this.store.listDefinitions(this.owner, projectKey)) {
      try {
        const existing = await resolveFunctionDefinitionPaths(projectRoot, row.functionId);
        if (row.deleted) {
          for (const file of existing) await rm(file, { force: true });
          continue;
        }
        if (row.currentRevision === 0 || row.issues.length > 0) continue;
        const revision = await this.store.getRevision(this.owner, projectKey, row.functionId, row.currentRevision);
        if (!revision) continue;
        const format = detectOnDiskFormatFromRevisionText(revision.yaml);
        const preferred = existing.length === 1 && functionOnDiskFormatFromFileName(existing[0]!) !== undefined
          && (format === "js") === existing[0]!.endsWith(".function.js")
          ? existing[0]!
          : functionFilePath(projectRoot, row.functionId, format);
        this.guardPath(projectRoot, preferred);
        for (const file of existing) if (file !== preferred) await rm(file, { force: true });
        const current = await readFile(preferred, "utf8").catch(() => undefined);
        if (current === revision.yaml) continue;
        await mkdir(path.dirname(preferred), { recursive: true });
        await writeFileAtomic(preferred, revision.yaml);
        // The row's file hash is the revision's text, so the import below leaves it alone.
        if (row.fileHash !== hashText(revision.yaml)) {
          await this.store.updateDefinitionState(this.owner, projectKey, row.functionId, { fileHash: hashText(revision.yaml), issues: [], deleted: false }, this.iso());
        }
      } catch (error) {
        console.error(`function ${row.functionId}: its file could not be written from the store: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async recordConflict(
    projectKey: string,
    functionId: string,
    fileHash: string,
    issues: FunctionIssue[],
    row: FunctionDefinitionRow | undefined,
  ): Promise<void> {
    const now = this.iso();
    if (!row) await this.store.recordInvalid(this.owner, projectKey, functionId, fileHash, issues, now);
    else await this.store.updateDefinitionState(this.owner, projectKey, functionId, { fileHash, issues, deleted: false }, now);
  }

  private async applyFile(
    projectKey: string,
    functionId: string,
    text: string,
    fileHash: string,
    row: FunctionDefinitionRow | undefined,
    fileName: string,
  ): Promise<void> {
    const now = this.iso();
    const parsed = parseFunctionFile(text, fileName);
    const issues = !parsed.ok
      ? parsed.issues
      : parsed.value.id !== functionId
        ? [{ path: "id", code: "function.id_mismatch", message: `id must match the file name (${functionId})` }]
        : [];
    if (!parsed.ok || issues.length > 0) {
      if (!row) await this.store.recordInvalid(this.owner, projectKey, functionId, fileHash, issues, now);
      else await this.store.updateDefinitionState(this.owner, projectKey, functionId, { fileHash, issues, deleted: false }, now);
      return;
    }
    const current = row && row.currentRevision > 0 ? await this.store.getRevision(this.owner, projectKey, functionId, row.currentRevision) : undefined;
    if (current && current.definition.kind !== parsed.value.kind) {
      await this.store.updateDefinitionState(this.owner, 
        projectKey,
        functionId,
        {
          fileHash,
          deleted: false,
          issues: [{ path: "kind", code: "function.kind_immutable", message: "Kind cannot change in place" }],
        },
        now,
      );
      return;
    }
    if (current && sameFunctionDefinition(current.definition, parsed.value)) {
      await this.store.updateDefinitionState(this.owner, projectKey, functionId, { fileHash, issues: [], deleted: false }, now);
      return;
    }
    await this.store.saveRevision(this.owner, projectKey, {
      definition: parsed.value,
      yaml: text,
      sourceHash: functionSourceHash(parsed.value.source),
      contractVersion: FUNCTION_CONTRACT_VERSION,
      source: "file",
      summary: current ? "Edited outside the console" : "Added outside the console",
      fileHash,
      now,
    });
  }

  private async detail(projectRoot: string, functionId: string): Promise<FunctionDetail> {
    const projectKey = agentProjectKey(projectRoot);
    const row = await this.store.getDefinition(this.owner, projectKey, functionId);
    if (!row || row.deleted) throw new FunctionError("function.not_found");
    const revision = row.currentRevision > 0 ? await this.store.getRevision(this.owner, projectKey, functionId, row.currentRevision) : undefined;
    const runnable = row.issues.length === 0 && revision !== undefined;
    const definition = runnable ? revision.definition : null;
    const disk = this.onDiskLocation(projectRoot, functionId, revision?.yaml);
    return {
      id: functionId,
      name: definition?.name ?? revision?.definition.name ?? null,
      description: definition?.description ?? null,
      kind: definition?.kind ?? revision?.definition.kind ?? null,
      revision: row.currentRevision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      issues: row.issues,
      definition,
      yaml: runnable ? revision.yaml : null,
      sourceHash: runnable ? revision.sourceHash : null,
      contractVersion: runnable ? revision.contractVersion : null,
      path: disk?.relative ?? null,
      format: disk?.format ?? null,
    };
  }

  private onDiskLocation(
    projectRoot: string,
    functionId: string,
    revisionText: string | undefined,
  ): { relative: string; format: FunctionOnDiskFormat } | undefined {
    const paths = resolveFunctionDefinitionPathsSync(projectRoot, functionId);
    if (paths.length === 1) {
      const name = path.basename(paths[0]!);
      const format = functionOnDiskFormatFromFileName(name);
      if (format) return { relative: path.posix.join("functions", name), format };
    }
    if (revisionText !== undefined) {
      let format = detectOnDiskFormatFromRevisionText(revisionText);
      if (format === "yaml" && paths.some((candidate) => candidate.endsWith(".function.yml"))) {
        format = "yml";
      }
      const suffix =
        format === "js" ? ".function.js" : format === "yml" ? ".function.yml" : ".function.yaml";
      return { relative: path.posix.join("functions", `${functionId}${suffix}`), format };
    }
    return undefined;
  }

  private async resolveWriteFormat(projectRoot: string, functionId: string, requested?: FunctionOnDiskFormat): Promise<FunctionOnDiskFormat> {
    if (requested) return requested;
    const paths = await resolveFunctionDefinitionPaths(projectRoot, functionId);
    if (paths.length === 1) {
      const format = functionOnDiskFormatFromFileName(paths[0]!);
      if (format) return format;
    }
    const row = await this.store.getDefinition(this.owner, agentProjectKey(projectRoot), functionId);
    const revision = row && row.currentRevision > 0 ? await this.store.getRevision(this.owner, agentProjectKey(projectRoot), functionId, row.currentRevision) : undefined;
    if (revision?.yaml) return detectOnDiskFormatFromRevisionText(revision.yaml);
    return "js";
  }

  private async writeRevision(
    projectRoot: string,
    definition: FunctionDefinition,
    actor: FunctionActor,
    summary: string | null,
    format?: FunctionOnDiskFormat,
  ): Promise<void> {
    await this.guardWrite(projectRoot);
    const onDiskFormat = await this.resolveWriteFormat(projectRoot, definition.id, format);
    const fileText = serializeFunctionDefinitionForFormat(definition, onDiskFormat);
    const target = functionFilePath(projectRoot, definition.id, onDiskFormat);
    this.guardPath(projectRoot, target);
    await writeFileAtomic(target, fileText);
    await this.store.saveRevision(this.owner, agentProjectKey(projectRoot), {
      definition,
      yaml: fileText,
      sourceHash: functionSourceHash(definition.source),
      contractVersion: FUNCTION_CONTRACT_VERSION,
      source: actor.source,
      author: actor.author ?? null,
      summary,
      fileHash: hashText(fileText),
      now: this.iso(),
    });
  }

  private async functionExistsOnDisk(projectRoot: string, functionId: string): Promise<boolean> {
    return (await resolveFunctionDefinitionPaths(projectRoot, functionId)).length > 0;
  }

  private async removeFunctionFiles(projectRoot: string, functionId: string): Promise<void> {
    for (const suffix of functionDefinitionSuffixes()) {
      await rm(path.join(projectRoot, "functions", `${functionId}${suffix}`), { force: true });
    }
  }

  private parseOrThrow(raw: unknown): FunctionDefinition {
    const parsed = parseFunctionDefinition(raw);
    if (!parsed.ok) throw new FunctionError("function.invalid", "Function definition is invalid", { issues: parsed.issues });
    return parsed.value;
  }

  async create(
    projectRoot: string,
    raw: unknown,
    actor: FunctionActor,
    options: { format?: FunctionOnDiskFormat } = {},
  ): Promise<FunctionDetail> {
    const definition = this.parseOrThrow(raw);
    const createFormat = options.format === "yaml" || options.format === "yml" ? options.format : "js";
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      await this.guardWrite(projectRoot);
      const row = await this.store.getDefinition(this.owner, agentProjectKey(projectRoot), definition.id);
      if (row && !row.deleted && row.issues.length > 0) {
        throw new FunctionError("function.invalid", `Function "${definition.id}" cannot be created`, { issues: row.issues });
      }
      if ((await this.functionExistsOnDisk(projectRoot, definition.id)) || (row && !row.deleted)) {
        throw new FunctionError("function.exists", nameInUse("Function", definition.id));
      }
      await mkdir(path.join(projectRoot, "functions"), { recursive: true });
      await this.writeRevision(projectRoot, definition, actor, "Created", createFormat);
    });
    return this.get(projectRoot, definition.id);
  }

  async save(
    projectRoot: string,
    functionId: string,
    input: { baseRevision: number; definition: unknown; summary?: string | null },
    actor: FunctionActor,
  ): Promise<FunctionDetail> {
    const definition = this.parseOrThrow(input.definition);
    if (definition.id !== functionId) {
      throw new FunctionError("function.id_immutable", "The id cannot change", {
        issues: [{ path: "id", code: "function.id_immutable", message: "The id is fixed after creation" }],
      });
    }
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      await this.guardWrite(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const row = await this.store.getDefinition(this.owner, projectKey, functionId);
      if (!row || row.deleted || row.currentRevision === 0) throw new FunctionError("function.not_found");
      if (row.issues.length > 0) {
        throw new FunctionError("function.invalid", `Function "${functionId}" cannot be saved`, { issues: row.issues });
      }
      if (row.currentRevision !== input.baseRevision) {
        throw new FunctionError("function.conflict", "The function changed since it was loaded", { currentRevision: row.currentRevision });
      }
      const current = await this.store.getRevision(this.owner, projectKey, functionId, row.currentRevision);
      if (!current) throw new FunctionError("function.revision_not_found");
      if (current.definition.kind !== definition.kind) {
        throw new FunctionError("function.kind_immutable", "Kind cannot change in place", {
          issues: [{ path: "kind", code: "function.kind_immutable", message: "Kind cannot change in place" }],
        });
      }
      if (sameFunctionDefinition(current.definition, definition)) return;
      await this.writeRevision(projectRoot, definition, actor, input.summary?.trim() || null);
    });
    return this.get(projectRoot, functionId);
  }

  async duplicate(
    projectRoot: string,
    functionId: string,
    input: { id: string; format?: FunctionOnDiskFormat },
    actor: FunctionActor,
  ): Promise<FunctionDetail> {
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      await this.guardWrite(projectRoot);
      const current = await this.detail(projectRoot, functionId);
      if (!current.definition) {
        throw new FunctionError("function.invalid", "Fix the function file before duplicating it", { issues: current.issues });
      }
      const definition = this.parseOrThrow({ ...current.definition, id: input.id });
      const row = await this.store.getDefinition(this.owner, agentProjectKey(projectRoot), definition.id);
      if ((await this.functionExistsOnDisk(projectRoot, definition.id)) || (row && !row.deleted)) {
        throw new FunctionError("function.exists", nameInUse("Function", definition.id));
      }
      await mkdir(path.join(projectRoot, "functions"), { recursive: true });
      const format = input.format ?? current.format ?? undefined;
      await this.writeRevision(projectRoot, definition, actor, `Duplicated from ${functionId}`, format);
    });
    return this.get(projectRoot, input.id);
  }

  /** Also count the agents `lookup` names as using a function, for a Host whose agent definitions are in its store. */
  useAgentUsages(lookup: (projectRoot: string, functionId: string) => Promise<FunctionUsage[]>): void {
    this.agentUsages = lookup;
  }

  async delete(projectRoot: string, functionId: string): Promise<{ deleted: true }> {
    await this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      await this.guardWrite(projectRoot);
      const row = await this.store.getDefinition(this.owner, agentProjectKey(projectRoot), functionId);
      if (!row || row.deleted) throw new FunctionError("function.not_found");
      const usages = await findFunctionUsages(projectRoot, functionId);
      if (!usages.ok) throw new FunctionError("function.catalog_unreadable", usages.message);
      const found = [...usages.usages];
      for (const usage of (await this.agentUsages?.(projectRoot, functionId)) ?? []) {
        if (!found.some((known) => known.path === usage.path)) found.push(usage);
      }
      if (found.length > 0) {
        throw new FunctionError("function.in_use", "The function is still referenced", { usages: found });
      }
      await this.removeFunctionFiles(projectRoot, functionId);
      await this.store.updateDefinitionState(this.owner, agentProjectKey(projectRoot), functionId, { deleted: true, fileHash: null, issues: [] }, this.iso());
    });
    return { deleted: true };
  }

  async get(projectRoot: string, functionId: string): Promise<FunctionDetail> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      return this.detail(projectRoot, functionId);
    });
  }

  async list(projectRoot: string): Promise<FunctionSummary[]> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const rows = (await this.store.listDefinitions(this.owner, projectKey)).filter((row) => !row.deleted);
      const summaries: FunctionSummary[] = [];
      for (const row of rows) {
        const revision = row.currentRevision > 0 ? await this.store.getRevision(this.owner, projectKey, row.functionId, row.currentRevision) : undefined;
        const runnable = row.issues.length === 0 && revision !== undefined;
        summaries.push({
          id: row.functionId,
          name: runnable ? revision.definition.name : (revision?.definition.name ?? null),
          description: runnable ? (revision.definition.description ?? null) : null,
          kind: runnable ? revision.definition.kind : (revision?.definition.kind ?? null),
          revision: row.currentRevision,
          issues: row.issues,
          updatedAt: row.updatedAt,
        });
      }
      return summaries;
    });
  }

  async listRevisions(projectRoot: string, functionId: string): Promise<FunctionRevisionMeta[]> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      if (!(await this.store.getDefinition(this.owner, agentProjectKey(projectRoot), functionId))) throw new FunctionError("function.not_found");
      return this.store.listRevisions(this.owner, agentProjectKey(projectRoot), functionId);
    });
  }

  async getRevision(projectRoot: string, functionId: string, revision: number): Promise<FunctionRevision> {
    const found = await this.store.getRevision(this.owner, agentProjectKey(projectRoot), functionId, revision);
    if (!found) throw new FunctionError("function.revision_not_found");
    return found;
  }

  async attachmentIssues(projectRoot: string, uses: readonly FunctionUse[]): Promise<FunctionIssue[]> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      return attachmentIssuesFromFiles(projectRoot, uses);
    });
  }

  async pinRun(projectRoot: string, runId: string, functionIds: readonly string[]): Promise<FunctionPin[]> {
    return this.pin(projectRoot, "run", runId, functionIds);
  }

  async pinSession(projectRoot: string, sessionId: string, functionIds: readonly string[]): Promise<FunctionPin[]> {
    return this.pin(projectRoot, "session", sessionId, functionIds);
  }

  private async pin(
    projectRoot: string,
    scope: "run" | "session",
    scopeId: string,
    functionIds: readonly string[],
  ): Promise<FunctionPin[]> {
    return this.exclusive(projectRoot, async () => {
      await this.sync(projectRoot);
      const projectKey = agentProjectKey(projectRoot);
      const pins: FunctionPin[] = [];
      for (const functionId of functionIds) {
        const row = await this.store.getDefinition(this.owner, projectKey, functionId);
        if (!row || row.deleted || row.currentRevision === 0) throw new FunctionError("function.not_found", `Function "${functionId}" was not found`);
        if (row.issues.length > 0) {
          throw new FunctionError("function.invalid", `Function "${functionId}" cannot be pinned`, { issues: row.issues });
        }
        const revision = await this.store.getRevision(this.owner, projectKey, functionId, row.currentRevision);
        if (!revision) throw new FunctionError("function.revision_not_found");
        const pin: FunctionPin = {
          scope,
          scopeId,
          functionId,
          revision: revision.revision,
          sourceHash: revision.sourceHash,
          contractVersion: revision.contractVersion,
          pinnedAt: this.iso(),
        };
        pins.push(pin);
      }
      await this.store.savePins(this.owner, projectKey, pins);
      return pins;
    });
  }

  /**
   * Pins a run to the function definitions stored in its catalog revision. Reads only
   * `sources`; the project registry's current revisions are not changed.
   */
  async pinRunFromSources(
    projectRoot: string,
    runId: string,
    functionIds: readonly string[],
    sources: Readonly<Record<string, string>>,
  ): Promise<FunctionPin[]> {
    return this.exclusive(projectRoot, async () => {
      const projectKey = agentProjectKey(projectRoot);
      const pins: FunctionPin[] = [];
      for (const functionId of functionIds) {
        const names = functionDefinitionSuffixes()
          .map((suffix) => `functions/${functionId}${suffix}`)
          .filter((name) => Object.hasOwn(sources, name));
        if (names.length === 0) {
          throw new FunctionError("function.not_found", `Function "${functionId}" was not found`, {
            issues: [{ path: functionId, code: "function.missing", message: `Function "${functionId}" was not found` }],
          });
        }
        if (names.length > 1) {
          throw new FunctionError("function.invalid", `Function "${functionId}" cannot be pinned`, {
            issues: functionCatalogConflictIssues(
              functionId,
              listFunctionDefinitionFileEntries(names.map((name) => name.slice("functions/".length))),
            ),
          });
        }
        const name = names[0]!;
        const text = sources[name]!;
        const parsed = parseFunctionFile(text, name);
        if (!parsed.ok || parsed.value.id !== functionId) {
          throw new FunctionError("function.invalid", `Function "${functionId}" cannot be pinned`, {
            issues: parsed.ok
              ? [{ path: "id", code: "function.id_mismatch", message: `id must match the file name (${functionId})` }]
              : parsed.issues,
          });
        }
        let revision = await this.store.findRevisionByYaml(this.owner, projectKey, functionId, text);
        if (!revision) {
          const row = await this.store.getDefinition(this.owner, projectKey, functionId);
          const input = {
            definition: parsed.value,
            yaml: text,
            sourceHash: functionSourceHash(parsed.value.source),
            contractVersion: FUNCTION_CONTRACT_VERSION,
            source: "file" as const,
            summary: "Pinned from a run's catalog revision",
            now: this.iso(),
          };
          const number =
            row && row.currentRevision > 0
              ? await this.store.appendHistoricRevision(this.owner, projectKey, input)
              : await this.store.saveRevision(this.owner, projectKey, { ...input, fileHash: hashText(text) });
          revision = await this.store.getRevision(this.owner, projectKey, functionId, number);
        }
        if (!revision) throw new FunctionError("function.revision_not_found");
        const pin: FunctionPin = {
          scope: "run",
          scopeId: runId,
          functionId,
          revision: revision.revision,
          sourceHash: revision.sourceHash,
          contractVersion: revision.contractVersion,
          pinnedAt: this.iso(),
        };
        pins.push(pin);
      }
      await this.store.savePins(this.owner, projectKey, pins);
      return pins;
    });
  }

  async getPin(
    projectRoot: string,
    scope: "run" | "session",
    scopeId: string,
    functionId: string,
  ): Promise<FunctionPin | undefined> {
    return this.store.getPin(this.owner, agentProjectKey(projectRoot), scope, scopeId, functionId);
  }
}
