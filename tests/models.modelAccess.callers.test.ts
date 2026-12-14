import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createProviderAuthRuntime } from "../src/agent/providerAuth.js";
import { createJudgePriceLoader } from "../src/evals/engine/promptfoo/judgeServices.js";
import { ModelCatalog } from "../src/models/catalog.js";
import { createLocalModelAccess } from "../src/models/localModelAccess.js";
import type { ModelAccess } from "../src/models/modelAccess.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

function fakeRuntime() {
  return {
    getProviders: () => [{ id: "openrouter", name: "OpenRouter" }],
    getProviderAuthStatus: () => ({ configured: true }),
    listCredentials: async () => [{ providerId: "openrouter" }],
    getModels: () => [
      { id: "m", provider: "openrouter", cost: { input: 1, output: 2 } },
    ],
    refresh: async () => undefined,
  } as unknown as ModelRuntime;
}

describe("callers open model runtimes through model access", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "sf-access-callers-"));
    bindStageflowHomeForTests(home);
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("catalog asks for purpose catalog, local owner, ifExists, no refresh", async () => {
    const openModelRuntime = vi.fn(async () => fakeRuntime());
    const access: ModelAccess = { openModelRuntime };
    const catalog = new ModelCatalog({ owner: LOCAL_OWNER, cwd: home, modelAccess: access, cursor: () => ({ connected: false, modelIds: [] }) });
    const snapshot = await catalog.snapshot();
    expect(snapshot.models).toEqual(["openrouter/m"]);
    expect(openModelRuntime).toHaveBeenCalledWith({
      owner: LOCAL_OWNER,
      purpose: "catalog",
      refreshOnCreate: false,
      ifExists: true,
    });
  });

  it("catalog treats no runtime as nothing connected", async () => {
    const access: ModelAccess = { openModelRuntime: async () => undefined };
    const catalog = new ModelCatalog({ owner: LOCAL_OWNER, cwd: home, modelAccess: access, cursor: () => ({ connected: false, modelIds: [] }) });
    expect((await catalog.snapshot()).providers).toEqual([]);
  });

  it("provider auth asks for purpose provider-auth, local owner, no refresh", async () => {
    const openModelRuntime = vi.fn(async () => fakeRuntime());
    const authPath = path.join(home, "named", "auth.json");
    const runtime = await runWithOwner(LOCAL_OWNER, () => createProviderAuthRuntime({ openModelRuntime })(authPath));
    expect(runtime).toBeDefined();
    expect(openModelRuntime).toHaveBeenCalledWith({
      owner: LOCAL_OWNER,
      purpose: "provider-auth",
      binding: { authPath },
      refreshOnCreate: false,
    });
  });

  it("provider auth honors an explicit authPath that differs from the credential binding", async () => {
    const create = vi.fn(async () => fakeRuntime());
    const named = path.join(home, "named", "auth.json");
    const runtime = await runWithOwner(LOCAL_OWNER, () => createProviderAuthRuntime(
      createLocalModelAccess({ resolveAuthPath: () => path.join(home, "host", "auth.json"), create }),
    )(named));
    expect(runtime).toBeDefined();
    expect(create).toHaveBeenCalledWith({
      authPath: named,
      modelsPath: path.join(home, "named", "models.json"),
      refreshOnCreate: false,
    });
  });

  it("judge prices ask for purpose eval-prices, local owner, ifExists, no refresh", async () => {
    const openModelRuntime = vi.fn(async () => fakeRuntime());
    const prices = await createJudgePriceLoader({ openModelRuntime }, LOCAL_OWNER)(["openrouter/m"], home);
    expect(prices.get("openrouter/m")).toEqual({ inputPerMillion: 1, outputPerMillion: 2 });
    expect(openModelRuntime).toHaveBeenCalledWith({
      owner: LOCAL_OWNER,
      purpose: "eval-prices",
      refreshOnCreate: false,
      ifExists: true,
    });
  });

  it("judge prices are empty when there is no runtime", async () => {
    const prices = await createJudgePriceLoader({ openModelRuntime: async () => undefined }, LOCAL_OWNER)(["openrouter/m"], home);
    expect(prices.size).toBe(0);
  });
});
