import path from "node:path";
import type { DraftPackage } from "../config/draftPackage.js";
import type { DraftsSource } from "../drafts/drafts.js";
import { ownerKeyed } from "../owner/context.js";
import { isWorkshopDraftContext } from "../operatorAgent/draftContext.js";
import type {
  OperatorAgentToolResult,
  WorkshopDraftContext,
} from "../operatorAgent/types.js";
import {
  createWorkshopBuild,
  getWorkshopBuild,
  readWorkshopBuild,
  updateWorkshopBuild,
  type WorkshopBuildRecord,
} from "./buildStore.js";
import { updateWorkshopSessionActiveBuildId } from "./sessionStore.js";

export const WORKSHOP_UNLINKED_DRAFT_TOOL_ERROR =
  "No build is selected — draft tools cannot edit or save until a build is focused.";

const WORKSHOP_DRAFT_TOOL_NAMES = new Set([
  "read_draft",
  "validate_draft",
  "create_pipeline",
  "edit_pipeline",
  "create_stage",
  "edit_stage",
  "create_task",
  "edit_task",
  "save",
  "propose_draft",
]);

export type WorkshopPointerChange = {
  buildId: string;
  draft: DraftPackage;
};

export type WorkshopPinRegistry = {
  get(sessionId: string):
    | {
        getContext(): unknown;
        setContext(next: unknown): void;
      }
    | undefined;
  getPinnedBuildId(sessionId: string): string | null;
  setPinnedBuildId(sessionId: string, buildId: string | null): void;
  getLiveTurn(sessionId: string):
    | {
        onPointerChange?: (frame: WorkshopPointerChange) => void;
      }
    | undefined;
};

export class WorkshopPinCoordinator {
  private readonly sessionWriteTails = new Map<string, Promise<void>>();
  private readonly liveBySession = new Map<
    string,
    { storeRoot: string; drafts?: DraftsSource; registry: WorkshopPinRegistry }
  >();

  enqueueSessionWrite<T>(sessionId: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.sessionWriteTails.get(ownerKeyed(sessionId)) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.sessionWriteTails.set(
      ownerKeyed(sessionId),
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  registerLiveWorkshopSession(
    sessionId: string,
    live: { storeRoot: string; drafts?: DraftsSource; registry: WorkshopPinRegistry },
  ): void {
    this.liveBySession.set(ownerKeyed(sessionId), live);
  }

  unregisterLiveWorkshopSession(sessionId: string): void {
    this.liveBySession.delete(ownerKeyed(sessionId));
  }

  resolveLiveWorkshopBinding(context: unknown): {
    sessionId: string;
    registry: WorkshopPinRegistry;
    storeRoot: string;
    drafts: DraftsSource;
  } | null {
    if (!isWorkshopDraftContext(context) || !context.chatSessionId) return null;
    const live = this.liveBySession.get(ownerKeyed(context.chatSessionId));
    if (!live) return null;
    return {
      sessionId: context.chatSessionId,
      registry: live.registry,
      storeRoot: live.storeRoot,
      drafts: live.drafts ?? live.storeRoot,
    };
  }

  rejectUnlinkedWorkshopDraftTool(
    context: unknown,
    toolName: string,
  ): OperatorAgentToolResult | null {
    if (!WORKSHOP_DRAFT_TOOL_NAMES.has(toolName)) return null;
    if (!isWorkshopDraftContext(context) || !context.chatSessionId) return null;
    if (context.buildId) return null;
    return {
      ok: false,
      content: null,
      error: WORKSHOP_UNLINKED_DRAFT_TOOL_ERROR,
    };
  }

  async resolvePinnedSaveDestination(
    context: unknown,
    writeProjectRoot?: string | null,
  ): Promise<{ directory: string; pipelineFilename: string } | null> {
    if (
      !isWorkshopDraftContext(context) ||
      !context.buildId ||
      !context.chatSessionId
    ) {
      return null;
    }
    const live = this.liveBySession.get(ownerKeyed(context.chatSessionId));
    if (!live) return null;
    const build = await readWorkshopBuild(live.drafts ?? live.storeRoot, context.buildId);
    if (!build?.projectRoot || !build.relativePath) return null;
    if (writeProjectRoot?.trim()) {
      const tieRoot = path.resolve(build.projectRoot);
      const writeRoot = path.resolve(writeProjectRoot.trim());
      if (tieRoot !== writeRoot) return null;
    }
    return destinationFromRelativePath(build.relativePath);
  }

  async recordPinnedWorkshopSave(
    context: unknown,
    saved: {
      directory: string;
      pipelineFilename?: string;
      projectRoot: string;
      draft: DraftPackage;
      relativePath?: string;
    },
  ): Promise<void> {
    if (
      !isWorkshopDraftContext(context) ||
      !context.buildId ||
      !context.chatSessionId
    ) {
      return;
    }
    const live = this.liveBySession.get(ownerKeyed(context.chatSessionId));
    if (!live) return;
    const build = await readWorkshopBuild(live.drafts ?? live.storeRoot, context.buildId);
    if (!build) return;
    const pipelineFilename =
      saved.pipelineFilename?.trim() ||
      `${saved.draft.pipeline.id}.pipeline.yaml`;
    const relativePath = saved.relativePath?.trim()
      ? normalizeSavedRelativePath(saved.relativePath)
      : relativePathFromDestination(saved.directory, pipelineFilename);
    const updated = await updateWorkshopBuild(live.drafts ?? live.storeRoot, build.id, {
      draft: saved.draft,
      projectRoot: path.resolve(saved.projectRoot),
      relativePath,
    });
    const session = live.registry.get(context.chatSessionId);
    if (session) {
      session.setContext(
        bindPinnedBuildContext(session.getContext(), updated, context.chatSessionId),
      );
    }
    emitPointerChange(live.registry, context.chatSessionId, updated);
  }

  async pinWorkshopBuildOnCreate(input: {
    sessionId: string;
    draft: DraftPackage;
    registry: WorkshopPinRegistry;
    storeRoot: string;
    drafts?: DraftsSource;
  }): Promise<WorkshopBuildRecord> {
    const drafts = input.drafts ?? input.storeRoot;
    this.registerLiveWorkshopSession(input.sessionId, {
      storeRoot: input.storeRoot,
      drafts,
      registry: input.registry,
    });
    const existingId = input.registry.getPinnedBuildId(input.sessionId);
    if (existingId) {
      const existing = await readWorkshopBuild(drafts, existingId);
      if (existing) return existing;
    }
    const build = await createWorkshopBuild(drafts, { draft: input.draft });
    await movePinOntoBuild(this, input.registry, input.sessionId, build, drafts);
    return build;
  }

  async focusWorkshopBuildPointer(input: {
    sessionId: string;
    buildId: string;
    registry: WorkshopPinRegistry;
    storeRoot: string;
    drafts?: DraftsSource;
  }): Promise<{ pinMoved: boolean; activeBuildId: string }> {
    const drafts = input.drafts ?? input.storeRoot;
    const build = await getWorkshopBuild(drafts, input.buildId);
    this.registerLiveWorkshopSession(input.sessionId, {
      storeRoot: input.storeRoot,
      drafts,
      registry: input.registry,
    });
    const turnLive = input.registry.getLiveTurn(input.sessionId);
    if (turnLive) {
      await movePinOntoBuild(this, input.registry, input.sessionId, build, drafts);
      return { pinMoved: true, activeBuildId: build.id };
    }
    // A session that is gone keeps no pointer; the focus itself stands.
    await this.enqueueSessionWrite(input.sessionId, async () => {
      await updateWorkshopSessionActiveBuildId(drafts, input.sessionId, build.id);
    }).catch(() => undefined);
    return { pinMoved: false, activeBuildId: build.id };
  }
}

export function createWorkshopPinCoordinator(): WorkshopPinCoordinator {
  return new WorkshopPinCoordinator();
}

function destinationFromRelativePath(relativePath: string): {
  directory: string;
  pipelineFilename: string;
} {
  const normalized = relativePath.replace(/\\/g, "/");
  const pipelineFilename = path.posix.basename(normalized);
  const dir = path.posix.dirname(normalized);
  return {
    directory: dir === "." ? "." : dir,
    pipelineFilename,
  };
}

function relativePathFromDestination(
  directory: string,
  pipelineFilename: string,
): string {
  const dir = directory.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const file = path.posix.basename(pipelineFilename.trim().replace(/\\/g, "/"));
  if (!dir || dir === ".") return file;
  return `${dir.replace(/\/+$/, "")}/${file}`;
}

export function bindPinnedBuildContext(
  current: unknown,
  build: WorkshopBuildRecord,
  sessionId: string,
): WorkshopDraftContext {
  const base: WorkshopDraftContext = isWorkshopDraftContext(current)
    ? { ...current }
    : { draft: build.draft };
  const next: WorkshopDraftContext = {
    ...base,
    draft: build.draft,
    chatSessionId: sessionId,
    buildId: build.id,
  };
  if (build.projectRoot) next.projectRoot = build.projectRoot;
  else delete next.projectRoot;
  if (build.projectRoot && build.relativePath) {
    next.destination = destinationFromRelativePath(build.relativePath);
  } else {
    delete next.destination;
  }
  return next;
}

function emitPointerChange(
  registry: WorkshopPinRegistry,
  sessionId: string,
  build: WorkshopBuildRecord,
): void {
  registry.getLiveTurn(sessionId)?.onPointerChange?.({
    buildId: build.id,
    draft: build.draft,
  });
}

async function movePinOntoBuild(
  pin: WorkshopPinCoordinator,
  registry: WorkshopPinRegistry,
  sessionId: string,
  build: WorkshopBuildRecord,
  drafts: DraftsSource,
): Promise<void> {
  const session = registry.get(sessionId);
  if (session) {
    session.setContext(
      bindPinnedBuildContext(session.getContext(), build, sessionId),
    );
  }
  registry.setPinnedBuildId(sessionId, build.id);
  const written = pin.enqueueSessionWrite(sessionId, async () => {
    await updateWorkshopSessionActiveBuildId(drafts, sessionId, build.id);
  });
  emitPointerChange(registry, sessionId, build);
  await written.catch(() => undefined);
}

function normalizeSavedRelativePath(value: string): string {
  let trimmed = value.trim().replace(/\\/g, "/");
  while (trimmed.startsWith("./")) trimmed = trimmed.slice(2);
  return trimmed;
}