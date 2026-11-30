import path from "node:path";
import type { DraftPackage } from "../config/draftPackage.js";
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
    { storeRoot: string; registry: WorkshopPinRegistry }
  >();

  enqueueSessionWrite<T>(sessionId: string, fn: () => T): Promise<T> {
    const prev = this.sessionWriteTails.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.sessionWriteTails.set(
      sessionId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  registerLiveWorkshopSession(
    sessionId: string,
    live: { storeRoot: string; registry: WorkshopPinRegistry },
  ): void {
    this.liveBySession.set(sessionId, live);
  }

  unregisterLiveWorkshopSession(sessionId: string): void {
    this.liveBySession.delete(sessionId);
  }

  resolveLiveWorkshopBinding(context: unknown): {
    sessionId: string;
    registry: WorkshopPinRegistry;
    storeRoot: string;
  } | null {
    if (!isWorkshopDraftContext(context) || !context.chatSessionId) return null;
    const live = this.liveBySession.get(context.chatSessionId);
    if (!live) return null;
    return {
      sessionId: context.chatSessionId,
      registry: live.registry,
      storeRoot: live.storeRoot,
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

  resolvePinnedSaveDestination(
    context: unknown,
    writeProjectRoot?: string | null,
  ): { directory: string; pipelineFilename: string } | null {
    if (
      !isWorkshopDraftContext(context) ||
      !context.buildId ||
      !context.chatSessionId
    ) {
      return null;
    }
    const live = this.liveBySession.get(context.chatSessionId);
    if (!live) return null;
    const build = readWorkshopBuild(live.storeRoot, context.buildId);
    if (!build?.projectRoot || !build.relativePath) return null;
    if (writeProjectRoot?.trim()) {
      const tieRoot = path.resolve(build.projectRoot);
      const writeRoot = path.resolve(writeProjectRoot.trim());
      if (tieRoot !== writeRoot) return null;
    }
    return destinationFromRelativePath(build.relativePath);
  }

  recordPinnedWorkshopSave(
    context: unknown,
    saved: {
      directory: string;
      pipelineFilename?: string;
      projectRoot: string;
      draft: DraftPackage;
      relativePath?: string;
    },
  ): void {
    if (
      !isWorkshopDraftContext(context) ||
      !context.buildId ||
      !context.chatSessionId
    ) {
      return;
    }
    const live = this.liveBySession.get(context.chatSessionId);
    if (!live) return;
    const build = readWorkshopBuild(live.storeRoot, context.buildId);
    if (!build) return;
    const pipelineFilename =
      saved.pipelineFilename?.trim() ||
      `${saved.draft.pipeline.id}.pipeline.yaml`;
    const relativePath = saved.relativePath?.trim()
      ? normalizeSavedRelativePath(saved.relativePath)
      : relativePathFromDestination(saved.directory, pipelineFilename);
    const updated = updateWorkshopBuild(live.storeRoot, build.id, {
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

  pinWorkshopBuildOnCreate(input: {
    sessionId: string;
    draft: DraftPackage;
    registry: WorkshopPinRegistry;
    storeRoot: string;
  }): WorkshopBuildRecord {
    this.registerLiveWorkshopSession(input.sessionId, {
      storeRoot: input.storeRoot,
      registry: input.registry,
    });
    const existingId = input.registry.getPinnedBuildId(input.sessionId);
    if (existingId) {
      const existing = readWorkshopBuild(input.storeRoot, existingId);
      if (existing) return existing;
    }
    const build = createWorkshopBuild(input.storeRoot, { draft: input.draft });
    movePinOntoBuild(this, input.registry, input.sessionId, build, input.storeRoot);
    return build;
  }

  focusWorkshopBuildPointer(input: {
    sessionId: string;
    buildId: string;
    registry: WorkshopPinRegistry;
    storeRoot: string;
  }): { pinMoved: boolean; activeBuildId: string } {
    const build = getWorkshopBuild(input.storeRoot, input.buildId);
    this.registerLiveWorkshopSession(input.sessionId, {
      storeRoot: input.storeRoot,
      registry: input.registry,
    });
    const turnLive = input.registry.getLiveTurn(input.sessionId);
    if (turnLive) {
      movePinOntoBuild(
        this,
        input.registry,
        input.sessionId,
        build,
        input.storeRoot,
      );
      return { pinMoved: true, activeBuildId: build.id };
    }
    this.enqueueSessionWrite(input.sessionId, () => {
      updateWorkshopSessionActiveBuildId(
        input.storeRoot,
        input.sessionId,
        build.id,
      );
    });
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

function movePinOntoBuild(
  pin: WorkshopPinCoordinator,
  registry: WorkshopPinRegistry,
  sessionId: string,
  build: WorkshopBuildRecord,
  storeRoot: string,
): void {
  const session = registry.get(sessionId);
  if (session) {
    session.setContext(
      bindPinnedBuildContext(session.getContext(), build, sessionId),
    );
  }
  registry.setPinnedBuildId(sessionId, build.id);
  pin.enqueueSessionWrite(sessionId, () => {
    updateWorkshopSessionActiveBuildId(storeRoot, sessionId, build.id);
  });
  emitPointerChange(registry, sessionId, build);
}

function normalizeSavedRelativePath(value: string): string {
  let trimmed = value.trim().replace(/\\/g, "/");
  while (trimmed.startsWith("./")) trimmed = trimmed.slice(2);
  return trimmed;
}