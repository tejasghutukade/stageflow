import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { resolveModelRef } from "../src/agent/sessionStep.js";
import { createLocalModelAccess } from "../src/models/localModelAccess.js";
import { ModelAccessError } from "../src/models/modelAccess.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";

type Call = { authPath: string; modelsPath: string; refreshOnCreate?: boolean };

describe("createLocalModelAccess", () => {
  let dir: string;
  let calls: Call[];
  const runtime = { tag: "runtime" } as unknown as ModelRuntime;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sf-model-access-"));
    calls = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const make = (resolved = path.join(dir, "agent", "auth.json")) =>
    createLocalModelAccess({
      resolveAuthPath: () => resolved,
      create: async (options) => {
        calls.push(options);
        return runtime;
      },
    });

  it("rejects an owner other than the local owner", async () => {
    const access = make();
    await expect(
      access.openModelRuntime({ owner: ownerScope("other"), purpose: "agent" }),
    ).rejects.toMatchObject({ code: "MODEL_ACCESS_OWNER_UNSUPPORTED" });
    await expect(
      access.openModelRuntime({ owner: ownerScope("other"), purpose: "agent" }),
    ).rejects.toBeInstanceOf(ModelAccessError);
    expect(calls).toEqual([]);
  });

  it("puts models.json beside the resolved auth.json", async () => {
    const authPath = path.join(dir, "agent", "auth.json");
    expect(await make(authPath).openModelRuntime({ owner: LOCAL_OWNER, purpose: "operator" })).toBe(runtime);
    expect(calls).toEqual([{ authPath, modelsPath: path.join(dir, "agent", "models.json") }]);
  });

  it("prefers the binding over the resolver and keeps models.json beside it", async () => {
    const bound = path.join(dir, "stage-agent", "auth.json");
    await make().openModelRuntime({ owner: LOCAL_OWNER, purpose: "stage", binding: { authPath: bound } });
    expect(calls).toEqual([{ authPath: bound, modelsPath: path.join(dir, "stage-agent", "models.json") }]);
  });

  it("passes refreshOnCreate through only when set", async () => {
    const access = make();
    await access.openModelRuntime({ owner: LOCAL_OWNER, purpose: "catalog", refreshOnCreate: false });
    await access.openModelRuntime({ owner: LOCAL_OWNER, purpose: "stage" });
    expect(calls[0]?.refreshOnCreate).toBe(false);
    expect(calls[1]).not.toHaveProperty("refreshOnCreate");
  });

  it("returns undefined and creates nothing when ifExists is set and auth.json is missing", async () => {
    const authPath = path.join(dir, "agent", "auth.json");
    const access = make(authPath);
    expect(await access.openModelRuntime({ owner: LOCAL_OWNER, purpose: "catalog", ifExists: true })).toBeUndefined();
    expect(calls).toEqual([]);
    expect(existsSync(path.dirname(authPath))).toBe(false);
  });

  it("opens the runtime when ifExists is set and auth.json exists", async () => {
    const authPath = path.join(dir, "auth.json");
    writeFileSync(authPath, "{}\n");
    expect(await make(authPath).openModelRuntime({ owner: LOCAL_OWNER, purpose: "catalog", ifExists: true })).toBe(runtime);
    expect(calls).toHaveLength(1);
  });

  it("opens a new runtime on every call", async () => {
    const access = make();
    await access.openModelRuntime({ owner: LOCAL_OWNER, purpose: "agent" });
    await access.openModelRuntime({ owner: LOCAL_OWNER, purpose: "agent" });
    expect(calls).toHaveLength(2);
  });
});

describe("saved refs and credentials from before Pi 1.0", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sf-model-access-old-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function open(auth: object, models?: object): Promise<ModelRuntime> {
    const authPath = path.join(dir, "auth.json");
    writeFileSync(authPath, JSON.stringify(auth));
    if (models) writeFileSync(path.join(dir, "models.json"), JSON.stringify(models));
    const runtime = await createLocalModelAccess({ resolveAuthPath: () => authPath }).openModelRuntime({
      owner: LOCAL_OWNER,
      purpose: "stage",
    });
    if (runtime === undefined) throw new Error("no runtime");
    return runtime;
  }
  const key = { type: "api_key", key: "k" };
  const OLD = "azure-openai-responses";

  it("keeps an Azure key saved under the old provider id working", async () => {
    const runtime = await open({ [OLD]: key });
    const { model } = resolveModelRef(`${OLD}/gpt-5.4:high`, runtime);
    expect(model).toMatchObject({ provider: OLD, id: "gpt-5.4" });
    expect(await runtime.getAuth(model!)).toMatchObject({ auth: { apiKey: "k" } });
    expect((await runtime.listCredentials()).map((entry) => entry.providerId)).toEqual([OLD]);
  });

  it("keeps an old models.json Azure entry working", async () => {
    const runtime = await open({ [OLD]: key }, { providers: { [OLD]: { baseUrl: "https://example.test/openai/v1" } } });
    expect(resolveModelRef(`${OLD}/gpt-5.4`, runtime).model).toMatchObject({ provider: OLD, baseUrl: "https://example.test/openai/v1" });
  });

  it("reads an old Azure ref as the renamed provider when nothing is saved under the old id", async () => {
    const runtime = await open({ azure: key });
    expect(runtime.getProvider(OLD)).toBeUndefined();
    expect(resolveModelRef(`${OLD}/gpt-5.4`, runtime).model).toMatchObject({ provider: "azure", id: "gpt-5.4" });
  });

  it("keeps a model that left the catalog on the provider the ref names", async () => {
    const runtime = await open({ openai: key });
    for (const id of ["o3", "gpt-5-mini"]) {
      expect(resolveModelRef(`openai/${id}`, runtime).model?.provider).toBe("openai");
    }
  });

  it("keeps a retired model on the named provider when a gateway has a key too", async () => {
    for (const gateway of ["openrouter", "vercel-ai-gateway"]) {
      const runtime = await open({ openai: key, [gateway]: key });
      for (const id of ["o3", "gpt-5-mini", "gpt-5-mini:high"]) {
        expect(resolveModelRef(`openai/${id}`, runtime).model?.provider, `${id} with ${gateway}`).toBe("openai");
      }
    }
  });

  it("leaves an id OpenAI never listed on the gateway when both have keys", async () => {
    const runtime = await open({ openai: key, openrouter: key });
    const gatewayOnly = runtime
      .getModels("openrouter")
      .map((model) => model.id)
      .find((id) => id.startsWith("openai/gpt-oss-"))!;
    expect(resolveModelRef(gatewayOnly, runtime).model).toMatchObject({ provider: "openrouter", id: gatewayOnly });
  });

  it("reads an old Azure entry from a models.json with comments", async () => {
    writeFileSync(
      path.join(dir, "models.json"),
      `{ // our Azure\n "providers": { "${OLD}": { "baseUrl": "https://example.test/openai/v1" } } }`,
    );
    const runtime = await open({});
    expect(resolveModelRef(`${OLD}/gpt-5.4`, runtime).model).toMatchObject({ provider: OLD, baseUrl: "https://example.test/openai/v1" });
  });

  it("still finds an id with a slash on the gateway the Host has a key for", async () => {
    const runtime = await open({ openrouter: key });
    expect(resolveModelRef("openai/gpt-4o-2024-05-13", runtime).model?.provider).toBe("openrouter");
  });
});
