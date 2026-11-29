import { describe, expect, it } from "vitest";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRunStore } from "../src/runstore/createStore.js";
import { storeRootFor, resolveStoreRoot } from "../src/runstore/paths.js";
import { resolveProjectContext } from "../src/project/resolveProjectContext.js";
import { bootstrapStageflowHost } from "../src/server/bootstrap.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import {
  ensureSfOwnedAuthStore,
  sfOwnedAuthPath,
} from "../src/runtime/credentialBinding.js";
import {
  readCredentialSourceFromContext,
  writeCredentialSourceToContext,
  writeFactorySettingsForContext,
} from "../src/runtime/settingsFile.js";
import { globalSettingsFilePath } from "../src/runtime/settingsFile.js";
import { initTempGitRepo, withIsolatedHome } from "./helpers/projectContext.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

describe("runtime store resolution", () => {
  it("AE1: createRunStore from subdirectory context writes to git-root store", async () => {
    await withIsolatedHome(async () => {
      const { root, nested, cleanup } = await initTempGitRepo();
      try {
        const ctx = resolveProjectContext(nested);
        const store = createRunStore({ rootDir: ctx.projectRoot });
        const created = await store.createRun({
          owner: LOCAL_OWNER,
          pipelineId: "p1",
          taskYaml: "id: t1\n",
          taskId: "t1",
        });
        expect(created.runId.length).toBeGreaterThan(0);
        await access(path.join(storeRootFor(root), "state.db"));
        await expect(
          access(path.join(storeRootFor(nested), "state.db")),
        ).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });
  });

  it("AE3: non-git context stores under HOME/.stageflow", async () => {
    await withIsolatedHome(async (home) => {
      const outside = path.join(home, "workspace");
      await mkdir(outside, { recursive: true });
      const ctx = resolveProjectContext(outside);
      createRunStore({ rootDir: ctx.projectRoot });
      await access(path.join(home, ".stageflow", "state.db"));
    });
  });

  it("AE4: sf_owned auth is global even inside git repo", async () => {
    await withIsolatedHome(async (home) => {
      const { nested, cleanup } = await initTempGitRepo();
      try {
        resolveProjectContext(nested);
        const authPath = ensureSfOwnedAuthStore();
        expect(authPath).toBe(sfOwnedAuthPath());
        expect(authPath).toBe(path.join(home, ".stageflow", "agent", "auth.json"));
        await expect(
          access(path.join(storeRootFor(nested), "agent", "auth.json")),
        ).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });
  });

  it("AE5: project credentialSource overrides global", async () => {
    await withIsolatedHome(async (home) => {
      const { root, nested, cleanup } = await initTempGitRepo();
      try {
        const globalCtx = resolveProjectContext(home);
        writeFactorySettingsForContext(globalCtx, {
          credentialSource: "sf_owned",
        });
        const projectCtx = resolveProjectContext(nested);
        await mkdir(storeRootFor(root), { recursive: true });
        await writeFile(
          path.join(storeRootFor(root), "settings.json"),
          `${JSON.stringify({ credentialSource: "sf_owned" }, null, 2)}\n`,
        );
        expect(readCredentialSourceFromContext(projectCtx)).toBe("sf_owned");
        expect(globalSettingsFilePath()).toBe(
          path.join(home, ".stageflow", "settings.json"),
        );
        const projectSettings = path.join(
          storeRootFor(root),
          "settings.json",
        );
        await access(projectSettings);
      } finally {
        await cleanup();
      }
    });
  });

  it("bootstrapStageflowHost stores runs at the global home regardless of which project it was launched from", async () => {
    await withIsolatedHome(async (home) => {
      const repoA = await initTempGitRepo();
      const repoB = await initTempGitRepo();
      try {
        const bootA = await bootstrapStageflowHost({
          agent: scriptedFakeAgent([]),
          cwd: repoA.root,
        });
        await bootA.mcpHandler.close();
        const bootB = await bootstrapStageflowHost({
          agent: scriptedFakeAgent([]),
          cwd: repoB.root,
        });
        await bootB.mcpHandler.close();

        const globalHome = path.join(home, ".stageflow");
        await access(path.join(resolveStoreRoot(globalHome), "state.db"));
        await expect(
          access(path.join(storeRootFor(repoA.root), "state.db")),
        ).rejects.toThrow();
        await expect(
          access(path.join(storeRootFor(repoB.root), "state.db")),
        ).rejects.toThrow();
      } finally {
        await repoA.cleanup();
        await repoB.cleanup();
      }
    });
  });

  it("AE7: legacy .software-factory migrates at git root", async () => {
    await withIsolatedHome(async () => {
      const { root, nested, cleanup } = await initTempGitRepo();
      try {
        const legacy = path.join(root, ".software-factory");
        await mkdir(legacy, { recursive: true });
        await writeFile(
          path.join(legacy, "settings.json"),
          `${JSON.stringify({ maxConcurrent: 2 }, null, 2)}\n`,
        );
        const ctx = resolveProjectContext(nested);
        createRunStore({ rootDir: ctx.projectRoot });
        await access(path.join(storeRootFor(root), "state.db"));
        await access(path.join(storeRootFor(root), "settings.json"));
        await expect(access(legacy)).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });
  });

});
