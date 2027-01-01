import { beforeEach, describe, expect, it } from "vitest";
import type { DraftPackage } from "../src/config/draftPackage.js";
import {
  createWorkshopBuild,
  getWorkshopBuild,
  listWorkshopBuilds,
} from "../src/workshop/buildStore.js";
import {
  WorkshopPinCoordinator,
  type WorkshopPinRegistry,
  type WorkshopPointerChange,
} from "../src/workshop/workshopPin.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const draft: DraftPackage = {
  pipeline: { id: "demo", stages: [] },
};

function mockRegistry(
  sessionId: string,
  opts: {
    pinnedBuildId?: string | null;
    liveTurn?: boolean;
    onPointerChange?: (frame: WorkshopPointerChange) => void;
  } = {},
): WorkshopPinRegistry & {
  pinnedBuildId: string | null;
  context: unknown;
} {
  const state = {
    pinnedBuildId:
      opts.pinnedBuildId === undefined ? ("build-1" as string | null) : opts.pinnedBuildId,
    context: {
      draft,
      chatSessionId: sessionId,
      buildId: opts.pinnedBuildId === undefined ? "build-1" : opts.pinnedBuildId,
    } as unknown,
  };
  return {
    get pinnedBuildId() {
      return state.pinnedBuildId;
    },
    get context() {
      return state.context;
    },
    get: () => ({
      getContext: () => state.context,
      setContext: (next: unknown) => {
        state.context = next;
      },
    }),
    getPinnedBuildId: () => state.pinnedBuildId,
    setPinnedBuildId: (_sessionId: string, buildId: string | null) => {
      state.pinnedBuildId = buildId;
    },
    getLiveTurn: () =>
      opts.liveTurn
        ? { onPointerChange: opts.onPointerChange }
        : undefined,
  };
}

describe("workshop pin save tie", () => {
  let pin: WorkshopPinCoordinator;

  beforeEach(() => {
    pin = new WorkshopPinCoordinator();
  });

  it("pin.resolvePinnedSaveDestination ignores tie when write root differs", async () => {
    await withIsolatedHome(async (home) => {
      const storeRoot = home;
      await createWorkshopBuild(storeRoot, {
        id: "build-1",
        draft,
        projectRoot: "/opt/stageflow",
        relativePath: "examples/demo.pipeline.yaml",
      });
      const sessionId = "sess-1";
      pin.registerLiveWorkshopSession(sessionId, {
        storeRoot,
        registry: mockRegistry(sessionId),
      });
      const pinned = await pin.resolvePinnedSaveDestination(
        {
          draft,
          chatSessionId: sessionId,
          buildId: "build-1",
          projectRoot: "/opt/stageflow",
        },
        "/catalog",
      );
      expect(pinned).toBeNull();
      const sameRoot = await pin.resolvePinnedSaveDestination(
        {
          draft,
          chatSessionId: sessionId,
          buildId: "build-1",
          projectRoot: "/opt/stageflow",
        },
        "/opt/stageflow",
      );
      expect(sameRoot).toEqual({
        directory: "examples",
        pipelineFilename: "demo.pipeline.yaml",
      });
    });
  });

  it("pin.recordPinnedWorkshopSave replaces an existing stale tie", async () => {
    await withIsolatedHome(async (home) => {
      
      const storeRoot = home;
      await createWorkshopBuild(storeRoot, {
        id: "build-1",
        draft,
        projectRoot: "/opt/stageflow",
        relativePath: "examples/demo.pipeline.yaml",
      });
      const sessionId = "sess-1";
      pin.registerLiveWorkshopSession(sessionId, {
        storeRoot,
        registry: mockRegistry(sessionId),
      });
      await pin.recordPinnedWorkshopSave(
        {
          draft,
          chatSessionId: sessionId,
          buildId: "build-1",
        },
        {
          directory: "workshop/demo",
          projectRoot: "/catalog",
          draft,
          relativePath: "workshop/demo.pipeline.yaml",
        },
      );
      const build = await getWorkshopBuild(storeRoot, "build-1");
      expect(build.projectRoot).toBe("/catalog");
      expect(build.relativePath).toBe("workshop/demo.pipeline.yaml");
    });
  });
});

describe("workshop pin focus and create", () => {
  let pin: WorkshopPinCoordinator;

  beforeEach(() => {
    pin = new WorkshopPinCoordinator();
  });

  it("mid-turn focus moves an existing pin onto the focused build", async () => {
    await withIsolatedHome(async (home) => {
      const storeRoot = home;
      await createWorkshopBuild(storeRoot, {
        id: "build-a",
        draft: { pipeline: { id: "alpha", stages: [] } },
      });
      await createWorkshopBuild(storeRoot, {
        id: "build-b",
        draft: { pipeline: { id: "beta", stages: [] } },
      });
      const pointerFrames: string[] = [];
      const registry = mockRegistry("sess-focus", {
        pinnedBuildId: "build-a",
        liveTurn: true,
        onPointerChange: (frame) => pointerFrames.push(frame.buildId),
      });
      pin.registerLiveWorkshopSession("sess-focus", { storeRoot, registry });
      const focus = await pin.focusWorkshopBuildPointer({
        sessionId: "sess-focus",
        buildId: "build-b",
        registry,
        storeRoot,
      });
      expect(focus.pinMoved).toBe(true);
      expect(focus.activeBuildId).toBe("build-b");
      expect(registry.getPinnedBuildId("sess-focus")).toBe("build-b");
      expect(
        (registry.context as { draft: DraftPackage }).draft.pipeline.id,
      ).toBe("beta");
      expect(pointerFrames).toEqual(["build-b"]);
    });
  });

  it("create_build reuses the pinned build instead of creating Untitled", async () => {
    await withIsolatedHome(async (home) => {
      
      const storeRoot = home;
      await createWorkshopBuild(storeRoot, {
        id: "build-open",
        draft: { pipeline: { id: "alpha", stages: [] } },
      });
      const registry = mockRegistry("sess-create", {
        pinnedBuildId: "build-open",
        liveTurn: true,
      });
      pin.registerLiveWorkshopSession("sess-create", { storeRoot, registry });
      const build = await pin.pinWorkshopBuildOnCreate({
        sessionId: "sess-create",
        draft: { pipeline: { id: "untitled", stages: [] } },
        registry,
        storeRoot,
      });
      expect(build.id).toBe("build-open");
      expect(build.draft.pipeline.id).toBe("alpha");
      expect((await listWorkshopBuilds(storeRoot)).map((row) => row.id)).toEqual([
        "build-open",
      ]);
    });
  });

  it("create_build creates Untitled when no pin exists", async () => {
    await withIsolatedHome(async (home) => {
      
      const storeRoot = home;
      const registry = mockRegistry("sess-blank", {
        pinnedBuildId: null,
        liveTurn: true,
      });
      pin.registerLiveWorkshopSession("sess-blank", { storeRoot, registry });
      const build = await pin.pinWorkshopBuildOnCreate({
        sessionId: "sess-blank",
        draft: { pipeline: { id: "untitled", stages: [] } },
        registry,
        storeRoot,
      });
      expect(build.draft.pipeline.id).toBe("untitled");
      expect(registry.getPinnedBuildId("sess-blank")).toBe(build.id);
      expect(await listWorkshopBuilds(storeRoot)).toHaveLength(1);
    });
  });
});
