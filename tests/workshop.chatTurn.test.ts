import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { createDraftPackage, type DraftPackage } from "../src/config/draftPackage.js";
import {
  createWorkshopOperatorHost,
  type WorkshopOperatorHostOptions,
  emptyDraftPackage,
  invokeProfileTool,
  proposeStageFromUserMessage,
  readDraftFromContext,
  type OperatorAgentModel,
} from "../src/operatorAgent/index.js";
import {
  chunkAssistantText,
  iterateWorkshopChatStreamFrames,
  runWorkshopChatTurn,
  stopWorkshopChatTurn,
  undoWorkshopSessionMutation,
  WorkshopChatSessionRegistry,
  WorkshopSessionStoreError,
} from "../src/workshop/chatTurn.js";
import { WorkshopPinCoordinator } from "../src/workshop/workshopPin.js";
import type { FakeOperatorTurn } from "../src/operatorAgent/fakeHost.js";
import { LAST_RESORT_MODEL } from "../src/models/catalog.js";
import {
  createWorkshopBuild,
  getWorkshopBuild,
  listWorkshopBuilds,
} from "../src/workshop/buildStore.js";
import {
  createWorkshopSession,
  getWorkshopSession,
  resolveWorkshopSessionStoreRoot,
  updateWorkshopSessionActiveBuildId,
} from "../src/workshop/sessionStore.js";
import {
  initTempGitRepo,
  withIsolatedHome,
} from "./helpers/projectContext.js";

function openWorkshopRegistry(
  scriptOrOptions?: FakeOperatorTurn[] | WorkshopOperatorHostOptions,
) {
  const pin = new WorkshopPinCoordinator();
  const host = Array.isArray(scriptOrOptions)
    ? createWorkshopOperatorHost({ script: scriptOrOptions, workshopPin: pin })
    : createWorkshopOperatorHost({ ...(scriptOrOptions ?? {}), workshopPin: pin });
  const registry = new WorkshopChatSessionRegistry(host, pin);
  return { host, registry, pin };
}

const SAVE_MODEL = "anthropic/claude-sonnet-4-5";
const SAVE_IO = {
  io: {
    input: { schema: { type: "object" } },
    output: { schema: { type: "object" } },
  },
};

function savableDraft(id: string, prompt = "Clarify"): DraftPackage {
  return {
    pipeline: {
      id,
      stages: [{ id: "clarify", uses: "./clarify.yaml", entry: true }],
    },
    stages: [
      {
        path: "./clarify.yaml",
        body: {
          id: "clarify",
          system_prompt: prompt,
          model: SAVE_MODEL,
          ...SAVE_IO,
        },
      },
    ],
  };
}

describe("runWorkshopChatTurn", () => {
  it("applies the proposed stage immediately, returns an undo card, and honors the session model", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      const created = await createWorkshopSession(storeRoot, { id: "sess-1" });
      const { host, registry, pin } = openWorkshopRegistry([{ type: "propose_stage" }]);
      const draft = emptyDraftPackage("demo");
      const result = await runWorkshopChatTurn({
        sessionId: created.id,
        draft,
        message: "intake form review",
        host,
        registry,
        storeRoot,
        model: "openai/gpt-5",
        settingsDefault: "anthropic/claude-sonnet-4-5",
      });

      expect(result.sessionId).toBe("sess-1");
      expect(result.autoApply).toBe(false);
      expect(result.model).toBe("openai/gpt-5");
      expect(result.pending).not.toBeNull();
      expect(result.pending!.summary).toMatch(/Add stage/i);
      expect(result.pending!.nextDraft.pipeline.stages.length).toBe(1);
      expect(result.draft.pipeline.stages.length).toBe(1);
      expect(result.events.some((e) => e.type === "message")).toBe(true);
      expect(result.events.some((e) => e.type === "proposal")).toBe(true);
    });
  });

  it.each([
    { name: "settings default when session model is absent", settingsDefault: "openai/gpt-5", expected: "openai/gpt-5" },
    { name: "the catalog default when nothing is configured", settingsDefault: undefined, expected: LAST_RESORT_MODEL },
  ])("resolves the turn model from $name", async ({ settingsDefault, expected }) => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-model" });
      const { host, registry, pin } = openWorkshopRegistry([{ type: "echo" }]);
      const result = await runWorkshopChatTurn({
        sessionId: "sess-model",
        draft: emptyDraftPackage("demo"),
        message: "hello",
        host,
        registry,
        storeRoot,
        ...(settingsDefault ? { settingsDefault } : {}),
      });
      expect(result.model).toBe(expected);
      expect(result.events).toEqual([
        { type: "message", role: "assistant", text: "Got it: hello" },
      ]);
    });
  });

  it("reuses the same host session across two turns with the same sessionId", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-multi" });
      const { host, registry, pin } = openWorkshopRegistry([
        { type: "propose_stage" },
        { type: "echo" },
      ]);

      const first = await runWorkshopChatTurn({
        sessionId: "sess-multi",
        draft: emptyDraftPackage("demo"),
        message: "intake form review",
        host,
        registry,
        storeRoot,
      });
      expect(first.draft.pipeline.stages.length).toBe(1);
      expect(registry.has("sess-multi")).toBe(true);
      const live = registry.get("sess-multi");
      expect(live).toBeDefined();

      const second = await runWorkshopChatTurn({
        sessionId: "sess-multi",
        draft: first.draft,
        message: "continue",
        host,
        registry,
        storeRoot,
      });
      expect(registry.get("sess-multi")).toBe(live);
      expect(second.events).toEqual([
        { type: "message", role: "assistant", text: "Got it: continue" },
      ]);
      // Host session retained prior mutation context; draft rebound from client.
      expect(second.draft.pipeline.stages.length).toBe(1);

      const stored = await getWorkshopSession(storeRoot, "sess-multi");
      expect(stored.title).toBe("intake form review");
      expect(stored.transcript.filter((m) => m.role === "user")).toHaveLength(
        2,
      );
      expect(
        stored.transcript.filter((m) => m.role === "assistant").length,
      ).toBeGreaterThanOrEqual(2);
    });
  });

  it("rejects unknown sessionId without create-on-missing", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      const { host, registry, pin } = openWorkshopRegistry([{ type: "echo" }]);
      await expect(
        runWorkshopChatTurn({
          sessionId: "missing",
          draft: emptyDraftPackage("demo"),
          message: "hello",
          host,
          registry,
          storeRoot,
        }),
      ).rejects.toBeInstanceOf(WorkshopSessionStoreError);
      expect(registry.has("missing")).toBe(false);
    });
  });

  it("rebinds the client-posted draft each turn", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-rebind" });
      const { host, registry, pin } = openWorkshopRegistry([
        { type: "propose_stage" },
        { type: "echo" },
      ]);

      await runWorkshopChatTurn({
        sessionId: "sess-rebind",
        draft: emptyDraftPackage("demo"),
        message: "intake form review",
        host,
        registry,
        storeRoot,
      });

      const clientDraft = emptyDraftPackage("client-owned");
      clientDraft.pipeline.stages = [
        { id: "from-client", name: "From client", prompt: "x" },
      ];
      const second = await runWorkshopChatTurn({
        sessionId: "sess-rebind",
        draft: clientDraft,
        message: "ping",
        host,
        registry,
        storeRoot,
      });
      expect(second.draft.pipeline.id).toBe("client-owned");
      expect(second.draft.pipeline.stages.map((s) => s.id)).toEqual([
        "from-client",
      ]);
    });
  });

  it("rejects mid-stream undo without rebinding a stale draft", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-inflight-undo" });
      let releaseSend!: () => void;
      const sendGate = new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      let markEntered!: () => void;
      const enteredSend = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const model: OperatorAgentModel = {
        async complete({ tools }) {
          proposeStageFromUserMessage(tools, "intake form review");
          markEntered();
          await sendGate;
          return {
            events: [
              { type: "message", role: "assistant", text: "working" },
            ],
          };
        },
      };
      const { host, registry, pin } = openWorkshopRegistry({ model });
      const liveDraft = emptyDraftPackage("live-host");
      liveDraft.pipeline.stages = [
        { id: "live-stage", name: "Live", prompt: "keep" },
      ];

      const turnPromise = runWorkshopChatTurn({
        sessionId: "sess-inflight-undo",
        draft: liveDraft,
        message: "intake form review",
        host,
        registry,
        storeRoot,
      });

      await enteredSend;
      expect(registry.isTurnInFlight("sess-inflight-undo")).toBe(true);

      const staleDraft = emptyDraftPackage("stale-client");
      staleDraft.pipeline.stages = [
        { id: "stale", name: "Stale", prompt: "wipe" },
      ];
      const undo = await undoWorkshopSessionMutation({
        sessionId: "sess-inflight-undo",
        draft: staleDraft,
        host,
        registry,
        storeRoot,
      });

      expect(undo.ok).toBe(false);
      if (undo.ok) throw new Error("expected conflict");
      expect(undo.reason).toBe("conflict");
      expect(undo.notice).toMatch(/in progress/i);
      expect(undo.draft.pipeline.id).not.toBe("stale-client");

      const hostDraft = readDraftFromContext(
        registry.get("sess-inflight-undo")!.getContext(),
      );
      expect(hostDraft.pipeline.id).not.toBe("stale-client");
      expect(hostDraft.pipeline.stages.map((s) => s.id)).not.toContain("stale");

      releaseSend();
      await turnPromise;
      expect(registry.isTurnInFlight("sess-inflight-undo")).toBe(false);
    });
  });

  it("abortTurn interrupts the in-flight prompt", async () => {
      await withIsolatedHome(async () => {
        const storeRoot = resolveWorkshopSessionStoreRoot();
        await createWorkshopSession(storeRoot, { id: "sess-abort" });
        let releaseSend!: () => void;
        const sendGate = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        let markEntered!: () => void;
        const enteredSend = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        let aborted = false;
        const model: OperatorAgentModel = {
          async complete() {
            markEntered();
            await sendGate;
            return {
              events: [
                { type: "message", role: "assistant", text: "stopped" },
              ],
            };
          },
          async abort() {
            aborted = true;
            releaseSend();
          },
        };
        const { host, registry, pin } = openWorkshopRegistry({ model });
        const turnPromise = runWorkshopChatTurn({
          sessionId: "sess-abort",
          draft: emptyDraftPackage("demo"),
          message: "stop this",
          host,
          registry,
          storeRoot,
        });

        await enteredSend;
        expect(await registry.abortTurn("sess-abort")).toBe(true);
        expect(aborted).toBe(true);
        const result = await turnPromise;
        expect(registry.isTurnInFlight("sess-abort")).toBe(false);
        expect(result.events).toEqual([
          { type: "message", role: "assistant", text: "stopped" },
        ]);
        expect(await registry.abortTurn("sess-abort")).toBe(false);
      });
    });

  it("a focus during an in-flight turn moves the pin and host onto B with the pointer", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-focus-inflight" });
      await createWorkshopBuild(storeRoot, {
        id: "build-a",
        draft: emptyDraftPackage("alpha"),
      });
      await createWorkshopBuild(storeRoot, {
        id: "build-b",
        draft: emptyDraftPackage("beta"),
      });
      await updateWorkshopSessionActiveBuildId(storeRoot, "sess-focus-inflight", "build-a");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const pointerFrames: string[] = [];
      const model: OperatorAgentModel = {
        async complete({ tools, profile }) {
          proposeStageFromUserMessage(tools, "intake form review");
          markEntered();
          await gate;
          await invokeProfileTool(profile, "edit_pipeline", { id: "beta-edited" }, tools);
          return {
            events: [
              { type: "message", role: "assistant", text: "now on b" },
            ],
          };
        },
      };
      const { host, registry, pin } = openWorkshopRegistry({ model });
      const turnPromise = runWorkshopChatTurn({
        sessionId: "sess-focus-inflight",
        draft: emptyDraftPackage("posted"),
        message: "intake form review",
        host,
        registry,
        storeRoot,
        onPointerChange: (frame) => {
          pointerFrames.push(frame.buildId);
        },
      });
      await entered;
      const hostDuring = readDraftFromContext(
        registry.get("sess-focus-inflight")!.getContext(),
      );
      expect(hostDuring.pipeline.id).toBe("alpha");
      expect(registry.getPinnedBuildId("sess-focus-inflight")).toBe("build-a");
      const focus = await pin.focusWorkshopBuildPointer({
        sessionId: "sess-focus-inflight",
        buildId: "build-b",
        registry,
        storeRoot,
      });
      expect(focus.pinMoved).toBe(true);
      expect(registry.getPinnedBuildId("sess-focus-inflight")).toBe("build-b");
      const hostAfterFocus = readDraftFromContext(
        registry.get("sess-focus-inflight")!.getContext(),
      );
      expect(hostAfterFocus.pipeline.id).toBe("beta");
      expect(hostAfterFocus.pipeline.stages).toEqual([]);
      release();
      const result = await turnPromise;
      expect(result.buildId).toBe("build-b");
      expect(result.draft.pipeline.id).toBe("beta-edited");
      expect(pointerFrames).toEqual(["build-b"]);
      expect((await getWorkshopSession(storeRoot, "sess-focus-inflight")).activeBuildId).toBe(
        "build-b",
      );
      expect((await getWorkshopBuild(storeRoot, "build-a")).draft.pipeline.id).toBe("alpha");
      expect((await getWorkshopBuild(storeRoot, "build-a")).draft.pipeline.stages).toEqual([]);
      expect((await getWorkshopBuild(storeRoot, "build-b")).draft.pipeline.id).toBe("beta-edited");
      expect((await getWorkshopBuild(storeRoot, "build-b")).draft.pipeline.stages).toEqual([]);
    });
  });

  it("stop names the pinned build id", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-stop-pin" });
      await createWorkshopBuild(storeRoot, {
        id: "build-stop",
        draft: emptyDraftPackage("alpha"),
      });
      await updateWorkshopSessionActiveBuildId(storeRoot, "sess-stop-pin", "build-stop");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const model: OperatorAgentModel = {
        async complete() {
          markEntered();
          await gate;
          return {
            events: [
              { type: "message", role: "assistant", text: "stopped" },
            ],
          };
        },
        async abort() {
          release();
        },
      };
      const { host, registry, pin } = openWorkshopRegistry({ model });
      const turnPromise = runWorkshopChatTurn({
        sessionId: "sess-stop-pin",
        draft: emptyDraftPackage("posted"),
        message: "stop",
        host,
        registry,
        storeRoot,
      });
      await entered;
      const stopped = await stopWorkshopChatTurn(registry, "sess-stop-pin");
      expect(stopped.stopped).toBe(true);
      expect(stopped.buildId).toBe("build-stop");
      expect(stopped.draft?.pipeline.id).toBe("alpha");
      await turnPromise;
    });
  });

  it("save on a tied build writes the stored path and keeps the id", async () => {
    const repo = await initTempGitRepo();
    try {
      await withIsolatedHome(async () => {
        const storeRoot = resolveWorkshopSessionStoreRoot();
        await mkdir(path.join(repo.root, "pipelines"), { recursive: true });
        const original = savableDraft("tied-pipe", "on disk");
        const createdFile = await createDraftPackage(repo.root, {
          directory: "pipelines",
          draft: original,
          pipelineFilename: "tied-pipe.pipeline.yaml",
        });
        expect(createdFile.ok).toBe(true);
        await createWorkshopSession(storeRoot, { id: "sess-tied-save" });
        const edited = savableDraft("tied-pipe", "from the pinned build");
        await createWorkshopBuild(storeRoot, {
          id: "build-tied",
          draft: edited,
          projectRoot: repo.root,
          relativePath: "pipelines/tied-pipe.pipeline.yaml",
        });
        await updateWorkshopSessionActiveBuildId(
          storeRoot,
          "sess-tied-save",
          "build-tied",
        );
        const { host, registry, pin } = openWorkshopRegistry({
          projectRoot: repo.root,
          script: [
            {
              type: "call_tool",
              name: "save",
              args: {
                directory: "elsewhere",
                pipelineFilename: "nope.pipeline.yaml",
                mode: "overwrite",
              },
            },
          ],
        });
        void pin;
        const result = await runWorkshopChatTurn({
          sessionId: "sess-tied-save",
          draft: emptyDraftPackage("posted"),
          message: "save it",
          host,
          registry,
          storeRoot,
        });
        const tool = result.events.find((event) => event.type === "tool_result");
        expect(tool?.type).toBe("tool_result");
        if (tool?.type !== "tool_result") return;
        expect(tool.result.ok).toBe(true);
        const yaml = await readFile(
          path.join(repo.root, "pipelines", "clarify.yaml"),
          "utf8",
        );
        expect(yaml).toContain("from the pinned build");
        const pipelineYaml = await readFile(
          path.join(repo.root, "pipelines", "tied-pipe.pipeline.yaml"),
          "utf8",
        );
        expect(pipelineYaml).toContain("tied-pipe");
        await expect(
          readFile(
            path.join(repo.root, "elsewhere", "nope.pipeline.yaml"),
            "utf8",
          ),
        ).rejects.toThrow();
        const stored = await getWorkshopBuild(storeRoot, "build-tied");
        expect(stored.id).toBe("build-tied");
        expect(stored.projectRoot).toBe(repo.root);
        expect(stored.relativePath).toBe("pipelines/tied-pipe.pipeline.yaml");
      });
    } finally {
      await repo.cleanup();
    }
  });

  it("save on an untitled build with no operator destination writes to workspace", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-untitled-save" });
      await createWorkshopBuild(storeRoot, {
        id: "build-untitled",
        draft: savableDraft("untitled-pipe"),
      });
      await updateWorkshopSessionActiveBuildId(
        storeRoot,
        "sess-untitled-save",
        "build-untitled",
      );
      const { host, registry, pin } = openWorkshopRegistry([
        { type: "call_tool", name: "save", args: {} },
      ]);
      const result = await runWorkshopChatTurn({
        sessionId: "sess-untitled-save",
        draft: emptyDraftPackage("posted"),
        message: "save somewhere",
        host,
        registry,
        storeRoot,
      });
      const tool = result.events.find((event) => event.type === "tool_result");
      expect(tool?.type).toBe("tool_result");
      if (tool?.type !== "tool_result") return;
      expect(tool.result.ok).toBe(true);
      const stored = await getWorkshopBuild(storeRoot, "build-untitled");
      expect(stored.id).toBe("build-untitled");
      expect(stored.projectRoot).toBeTruthy();
      expect(stored.relativePath).toMatch(/untitled-pipe\.pipeline\.yaml$/);
    });
  });

  it("a successful save of an untitled build records that destination on the same id", async () => {
    const repo = await initTempGitRepo();
    try {
      await withIsolatedHome(async () => {
        const storeRoot = resolveWorkshopSessionStoreRoot();
        await mkdir(path.join(repo.root, "pipelines"), { recursive: true });
        await createWorkshopSession(storeRoot, { id: "sess-save-dest" });
        await createWorkshopBuild(storeRoot, {
          id: "build-save",
          draft: savableDraft("saved-new"),
        });
        await updateWorkshopSessionActiveBuildId(storeRoot, "sess-save-dest", "build-save");
        const { host, registry } = openWorkshopRegistry({
          projectRoot: repo.root,
          script: [
            {
              type: "call_tool",
              name: "save",
              args: { directory: "pipelines", mode: "create" },
            },
          ],
        });
        const result = await runWorkshopChatTurn({
          sessionId: "sess-save-dest",
          draft: emptyDraftPackage("posted"),
          message: "save to pipelines",
          host,
          registry,
          storeRoot,
        });
        const tool = result.events.find((event) => event.type === "tool_result");
        expect(tool?.type).toBe("tool_result");
        if (tool?.type !== "tool_result") return;
        expect(tool.result.ok).toBe(true);
        const stored = await getWorkshopBuild(storeRoot, "build-save");
        expect(stored.id).toBe("build-save");
        expect(stored.projectRoot).toBe(path.resolve(repo.root));
        expect(stored.relativePath).toBe("pipelines/saved-new.pipeline.yaml");
        const yaml = await readFile(
          path.join(repo.root, "pipelines", "saved-new.pipeline.yaml"),
          "utf8",
        );
        expect(yaml).toContain("saved-new");
      });
    } finally {
      await repo.cleanup();
    }
  });

  it("binds projectRoot on chat turns so agent save uses the catalog root", async () => {
    const repo = await initTempGitRepo();
    try {
      await withIsolatedHome(async () => {
        const storeRoot = resolveWorkshopSessionStoreRoot();
        await createWorkshopSession(storeRoot, { id: "sess-save-root" });
        await createWorkshopBuild(storeRoot, {
          id: "build-chat-root",
          draft: savableDraft("chat-save-root"),
        });
        await updateWorkshopSessionActiveBuildId(
          storeRoot,
          "sess-save-root",
          "build-chat-root",
        );
        const { host, registry, pin } = openWorkshopRegistry([
          { type: "call_tool", name: "save", args: {} },
        ]);
        const result = await runWorkshopChatTurn({
          sessionId: "sess-save-root",
          draft: emptyDraftPackage("posted"),
          message: "save",
          host,
          registry,
          storeRoot,
          projectRoot: repo.root,
        });
        const tool = result.events.find((e) => e.type === "tool_result");
        expect(tool?.type).toBe("tool_result");
        if (tool?.type !== "tool_result") return;
        expect(tool.result.ok).toBe(true);
        const yaml = await readFile(
          path.join(
            repo.root,
            "workshop",
            "chat-save-root",
            "chat-save-root.pipeline.yaml",
          ),
          "utf8",
        );
        expect(yaml).toContain("id: chat-save-root");
        const stored = await getWorkshopBuild(storeRoot, "build-chat-root");
        expect(stored.projectRoot).toBe(path.resolve(repo.root));
      });
    } finally {
      await repo.cleanup();
    }
  });

  it("after a create on an unlinked turn, a later edit persists on the new build", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-create" });
      const pointerFrames: Array<{ buildId: string; draftId: string }> = [];
      const pin = new WorkshopPinCoordinator();
      let registry!: WorkshopChatSessionRegistry;
      const model: OperatorAgentModel = {
        async complete({ tools, profile }) {
          const build = await pin.pinWorkshopBuildOnCreate({
            sessionId: "sess-create",
            draft: emptyDraftPackage("fresh"),
            registry,
            storeRoot,
          });
          expect(build.projectRoot).toBeNull();
          expect(build.relativePath).toBeNull();
          await invokeProfileTool(profile, "edit_pipeline", { id: "renamed" }, tools);
          return {
            events: [
              { type: "message", role: "assistant", text: "created" },
            ],
          };
        },
      };
      const host = createWorkshopOperatorHost({ model, workshopPin: pin });
      registry = new WorkshopChatSessionRegistry(host, pin);
      const result = await runWorkshopChatTurn({
        sessionId: "sess-create",
        draft: emptyDraftPackage("posted"),
        message: "build me a pipeline",
        host,
        registry,
        storeRoot,
        onPointerChange: (frame) => {
          pointerFrames.push({
            buildId: frame.buildId,
            draftId: frame.draft.pipeline.id,
          });
        },
      });
      expect(pointerFrames).toEqual([
        { buildId: result.buildId, draftId: "fresh" },
      ]);
      expect(result.buildId).toBeTruthy();
      expect(result.draft.pipeline.id).toBe("renamed");
      const stored = await getWorkshopBuild(storeRoot, result.buildId!);
      expect(stored.id).toBe(result.buildId);
      expect(stored.draft.pipeline.id).toBe("renamed");
      expect(stored.projectRoot).toBeNull();
      expect((await getWorkshopSession(storeRoot, "sess-create")).activeBuildId).toBe(
        result.buildId,
      );
      expect(await listWorkshopBuilds(storeRoot)).toHaveLength(1);
    });
  });
});

describe("workshop chat stream frames", () => {
  it("characterization: post-hoc path chunks assistant text only after a completed turn", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-stream" });
      const { host, registry, pin } = openWorkshopRegistry([{ type: "echo" }]);
      const result = await runWorkshopChatTurn({
        sessionId: "sess-stream",
        draft: emptyDraftPackage("demo"),
        message: "hello world",
        host,
        registry,
        storeRoot,
      });
      // Baseline: iterateWorkshopChatStreamFrames only runs on a finished turn.
      expect(result.events.some((e) => e.type === "message")).toBe(true);
      const frames = [...iterateWorkshopChatStreamFrames(result)];
      const deltas = frames.filter((f) => f.type === "delta");
      expect(deltas.length).toBeGreaterThanOrEqual(1);
      expect(frames.some((f) => f.type === "event")).toBe(true);
      const done = frames.find((f) => f.type === "done");
      expect(done?.type).toBe("done");
      if (done?.type === "done") {
        expect(done.sessionId).toBe("sess-stream");
        expect(done.model).toBe(LAST_RESORT_MODEL);
        expect(done.draft.pipeline.id).toBe("demo");
      }
    });
  });

  it("forwards mid-turn onDelta callbacks before the turn resolves", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-mid-delta" });
      const deltas: string[] = [];
      let completeResolved = false;
      const model: OperatorAgentModel = {
        async complete({ onDelta, modelId }) {
          expect(modelId).toBe(LAST_RESORT_MODEL);
          onDelta?.("Hel");
          await new Promise((r) => setTimeout(r, 15));
          expect(completeResolved).toBe(false);
          onDelta?.("lo!");
          await new Promise((r) => setTimeout(r, 15));
          return {
            events: [
              { type: "message", role: "assistant", text: "Hello!" },
            ],
          };
        },
      };
      const { host, registry, pin } = openWorkshopRegistry({ model });
      const resultPromise = runWorkshopChatTurn({
        sessionId: "sess-mid-delta",
        draft: emptyDraftPackage("demo"),
        message: "hi",
        host,
        registry,
        storeRoot,
        onDelta: (text) => {
          expect(completeResolved).toBe(false);
          deltas.push(text);
        },
      });
      const result = await resultPromise;
      completeResolved = true;
      expect(deltas).toEqual(["Hel", "lo!"]);
      expect(result.events).toEqual([
        { type: "message", role: "assistant", text: "Hello!" },
      ]);
    });
  });

  it("tool-only / empty-text turn yields events without inventing Done.", async () => {
    await withIsolatedHome(async () => {
      const storeRoot = resolveWorkshopSessionStoreRoot();
      await createWorkshopSession(storeRoot, { id: "sess-tool-only" });
      const deltas: string[] = [];
      const model: OperatorAgentModel = {
        async complete({ tools }) {
          proposeStageFromUserMessage(tools, "intake form");
          return { events: [] };
        },
      };
      const { host, registry, pin } = openWorkshopRegistry({ model });
      const result = await runWorkshopChatTurn({
        sessionId: "sess-tool-only",
        draft: emptyDraftPackage("demo"),
        message: "intake form",
        host,
        registry,
        storeRoot,
        onDelta: (text) => deltas.push(text),
      });
      expect(deltas).toEqual([]);
      expect(result.events.some((e) => e.type === "proposal")).toBe(true);
      expect(
        result.events.some(
          (e) =>
            e.type === "message" &&
            typeof e.text === "string" &&
            e.text === "Done.",
        ),
      ).toBe(false);
      const frames = [...iterateWorkshopChatStreamFrames(result)];
      expect(frames.some((f) => f.type === "delta")).toBe(false);
      expect(frames.at(-1)?.type).toBe("done");
    });
  });

  it("chunkAssistantText splits deterministically", () => {
    expect(chunkAssistantText("abcdefgh", 3)).toEqual([
      "abc",
      "def",
      "gh",
    ]);
    expect(chunkAssistantText("")).toEqual([]);
  });
});
