import { afterEach, describe, expect, it, vi } from "vitest";
import { cp, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { createA2aInvocations } from "../src/a2a/service.js";
import { loadPublicationRegistry } from "../src/a2a/registry.js";
import { RateLimiter } from "../src/a2a/limits.js";
import { createRunStoreWithConnection } from "../src/runstore/createStore.js";
import { RunManager } from "../src/runtime/runManager.js";
import { publishChannel } from "../src/runtime/publishChannel.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { A2aStorage } from "../src/a2a/storage.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { parseObjectKey } from "../src/blobs/blobKey.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { localOwnerResolver } from "../src/owner/resolve.js";
import { supplierAgent, gatedAgent } from "./fixtures/a2a/agents.js";

const env = { PROCUREMENT_TOKEN: "p".repeat(40), OTHER_TOKEN: "o".repeat(40) };
const caller = { id: "procurement" };
const roots: string[] = [];
afterEach(async () => {});

async function setup(configPath: string, agent = supplierAgent()) {
  const root = await mkdtemp(path.join(tmpdir(), "sf-a2a-invocations-"));
  roots.push(root);
  const { store } = createRunStoreWithConnection({ rootDir: root });
  const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: root });
  const registry = await loadPublicationRegistry(configPath, env);
  const invocations = createA2aInvocations(registry, manager, store, root, localOwnerResolver, undefined, new RateLimiter());
  return { invocations, manager };
}

function invoke(capability: string, input: unknown, messageId: string) {
  return {
    messageId,
    parts: [{ content: { $case: "data" as const, value: { contractVersion: 1, operation: "invoke", capability, input } } }],
  };
}

function answer(taskId: string, messageId: string, prompt: string, text: string) {
  return {
    messageId,
    taskId,
    parts: [{ content: { $case: "data" as const, value: { contractVersion: 1, operation: "answer", prompt, answer: { kind: "free_text", text } } } }],
  };
}

/** Polls stay under the per-caller rate limit even when a run takes a while to reach its gate. */
const pollPause = () => new Promise((resolve) => setTimeout(resolve, 50));

const supplierConfig = path.resolve("tests/fixtures/a2a/a2a.yaml");
const gatedConfig = path.resolve("tests/fixtures/a2a/gated.yaml");

describe("A2aInvocations (direct interface)", () => {
  it("runs invoke through clarify to a completed, frozen result", async () => {
    const { invocations } = await setup(supplierConfig);
    const submitted = await invocations.send(caller, invoke("supplier_assessment", { supplier: "Northstar" }, "m-1"));
    expect(["submitted", "working", "input-required"]).toContain(submitted.state);
    let task = submitted;
    for (let i = 0; i < 25 && task.state !== "input-required"; i += 1) {
      await pollPause();
      task = await invocations.get(caller, submitted.id);
    }
    expect(task.state).toBe("input-required");
    const handle = task.questions![0].handle;
    task = await invocations.send(caller, answer(submitted.id, "m-2", handle, "Yes."));
    for (let i = 0; i < 25 && task.state !== "completed"; i += 1) {
      await pollPause();
      task = await invocations.get(caller, submitted.id);
    }
    expect(task.state).toBe("completed");
    expect(task.result?.payload?.recommendation).toBe("approve");
    const listed = await invocations.list(caller, undefined);
    expect(listed.map((t) => t.id)).toContain(submitted.id);
  });

  it.each(["memory", "sqlite"] as const)("runs on a %s run store, keeping rows and artifact content under the caller's owner", async (kind) => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-a2a-${kind}-`));
    roots.push(root);
    const tenant = ownerScope("tenant");
    const store =
      kind === "memory"
        ? new MemoryRunStore({ workspaceRoot: path.join(root, "runs") })
        : createRunStoreWithConnection({ rootDir: root }).store;
    const blobs = new MemoryBlobStore();
    const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent: supplierAgent(), store, cwd: root });
    const registry = await loadPublicationRegistry(supplierConfig, env);
    const invocations = createA2aInvocations(
      registry,
      manager,
      store,
      root,
      async () => tenant,
      new A2aStorage(store.a2a, blobs),
      new RateLimiter(),
    );
    const submitted = await invocations.send(caller, invoke("supplier_assessment", { supplier: "Northstar" }, "m-1"));
    let task = submitted;
    for (let i = 0; i < 25 && task.state !== "input-required"; i += 1) {
      await pollPause();
      task = await invocations.get(caller, submitted.id);
    }
    task = await invocations.send(caller, answer(submitted.id, "m-2", task.questions![0].handle, "Yes."));
    for (let i = 0; i < 25 && task.state !== "completed"; i += 1) {
      await pollPause();
      task = await invocations.get(caller, submitted.id);
    }
    expect(task.state).toBe("completed");
    const [listed] = task.result!.artifacts;
    expect(listed).toMatchObject({ name: "assessment.md" });
    const read = await invocations.readArtifact(caller, submitted.id, listed!.id);
    expect(read.bytes.length).toBe(listed!.size);

    expect(await store.a2a.getTask(LOCAL_OWNER, submitted.id)).toBeUndefined();
    const [row] = await store.a2a.listArtifacts(tenant, submitted.id);
    expect(row!.blob_key).toBe(`a2a-artifacts/${submitted.id}/${listed!.id}`);
    expect(await blobs.head(tenant, parseObjectKey(row!.blob_key!))).toMatchObject({ size: listed!.size });
    expect(await blobs.head(LOCAL_OWNER, parseObjectKey(row!.blob_key!))).toBeUndefined();
  });

  it("reports no retained tasks for a caller id the owner resolver refuses", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-a2a-refused-"));
    roots.push(root);
    const store = new MemoryRunStore({ workspaceRoot: path.join(root, "runs") });
    const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent: supplierAgent(), store, cwd: root });
    const registry = await loadPublicationRegistry(supplierConfig, env);
    const invocations = createA2aInvocations(registry, manager, store, root, async () => undefined, undefined, new RateLimiter());
    await expect(invocations.hasTasksForCaller("new-caller")).resolves.toBe(false);
  });

  it("rejects a fourth message once the admission cap and dedup rules are both exercised", async () => {
    const { invocations } = await setup(supplierConfig);
    const a = await invocations.send(caller, invoke("supplier_assessment", { supplier: "A" }, "m-a"));
    const b = await invocations.send(caller, invoke("supplier_assessment", { supplier: "B" }, "m-b"));
    expect(a.id).not.toBe(b.id);
    const replay = await invocations.send(caller, invoke("supplier_assessment", { supplier: "A" }, "m-a"));
    expect(replay.id).toBe(a.id);
    await expect(
      invocations.send(caller, invoke("supplier_assessment", { supplier: "different" }, "m-a")),
    ).rejects.toMatchObject({ category: "message-conflict" });
    await expect(
      invocations.send(caller, invoke("supplier_assessment", { supplier: "C" }, "m-c")),
    ).rejects.toMatchObject({ category: "busy" });
  });

  it("never resolves an operator-only gate through answer, and isolates tasks per caller", async () => {
    const { invocations } = await setup(gatedConfig, gatedAgent());
    const submitted = await invocations.send(caller, invoke("gated_capability", { note: "please" }, "m-1"));
    await expect(invocations.get({ id: "other" }, submitted.id)).rejects.toMatchObject({ category: "not-found" });
    const forgedHandle = Buffer.from([submitted.id, "approve", "whatever"].join(":"), "utf8").toString("base64url");
    await expect(
      invocations.send(caller, answer(submitted.id, "m-2", forgedHandle, "yes")),
    ).rejects.toMatchObject({ category: "stale-question" });
  });

  it("rejects unknown capabilities and schema-invalid input without starting a run", async () => {
    const { invocations, manager } = await setup(supplierConfig);
    await expect(invocations.send(caller, invoke("does_not_exist", {}, "m-1"))).rejects.toMatchObject({ category: "unknown-capability" });
    await expect(invocations.send(caller, invoke("supplier_assessment", {}, "m-2"))).rejects.toMatchObject({ category: "invalid-input" });
    expect(manager.getActiveCount()).toBe(0);
  });

  it("forwards publication repository/ref onto the inline start task (U7)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-a2a-u7-"));
    roots.push(root);
    await cp(path.resolve("tests/fixtures/a2a"), root, { recursive: true });
    const configPath = path.join(root, "a2a.yaml");
    const config = parse(await readFile(configPath, "utf8"));
    config.publications[0].repository = "acme/api";
    config.publications[0].ref = "main";
    await writeFile(configPath, stringify(config));

    const { store } = createRunStoreWithConnection({ rootDir: root });
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent: supplierAgent(), store, cwd: root });
    const spy = vi.spyOn(manager, "startRunOnce").mockResolvedValue({
      ok: false,
      reason: "stopped for assertion",
      status: 500,
    });
    const registry = await loadPublicationRegistry(configPath, env);
    const invocations = createA2aInvocations(
      registry,
      manager,
      store,
      root,
      localOwnerResolver,
      undefined,
      new RateLimiter(),
    );
    await expect(
      invocations.send(caller, invoke("supplier_assessment", { supplier: "Northstar" }, "m-u7")),
    ).rejects.toMatchObject({ category: "invalid-input", message: "stopped for assertion" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({
          repository: "acme/api",
          ref: "main",
          goal: "Produce an evidence-backed supplier assessment.",
        }),
      }),
      expect.any(Object),
    );
    spy.mockRestore();
  });
});

describe("A2A publication on a channel", () => {
  async function channelSetup(field: Record<string, string>) {
    const root = await mkdtemp(path.join(tmpdir(), "sf-a2a-channel-"));
    roots.push(root);
    await cp(path.resolve("tests/fixtures/a2a"), root, { recursive: true });
    const configPath = path.join(root, "a2a.yaml");
    const config = parse(await readFile(configPath, "utf8"));
    Object.assign(config.publications[0], field);
    await writeFile(configPath, stringify(config));
    const { store } = createRunStoreWithConnection({ rootDir: path.join(root, ".home") });
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent: supplierAgent(), store, cwd: root });
    const spy = vi.spyOn(manager, "startRunOnce");
    const registry = await loadPublicationRegistry(configPath, env);
    const invocations = createA2aInvocations(registry, manager, store, root, localOwnerResolver, undefined, new RateLimiter());
    return { root, store, spy, invocations };
  }

  it("starts tasks from the channel's revision, and refuses with not-found before it is published", async () => {
    const s = await channelSetup({ channel: "stable" });
    await expect(
      s.invocations.send(caller, invoke("supplier_assessment", { supplier: "Northstar" }, "m-1")),
    ).rejects.toMatchObject({ category: "not-found" });
    expect(s.spy.mock.calls[0]?.[0]).toMatchObject({ revision: { channel: "stable" } });

    const realRoot = await realpath(s.root);
    const published = await publishChannel(
      { store: s.store },
      { owner: LOCAL_OWNER, target: { kind: "pipeline", projectRoot: realRoot, pipelineFile: "supplier.pipeline.yaml" }, channel: "stable" },
    );
    if (!published.ok) throw new Error(published.message);
    const task = await s.invocations.send(caller, invoke("supplier_assessment", { supplier: "Northstar" }, "m-2"));
    const runId = s.spy.mock.results.at(-1) && (await s.spy.mock.results.at(-1)!.value as { runId?: string }).runId;
    expect(task.id).toEqual(expect.any(String));
    expect((await s.store.readRunMeta(LOCAL_OWNER, runId!)).catalog_revision).toBe(published.revision);
  });

  it("rejects a publication that sets both pipeline_revision and channel", async () => {
    await expect(channelSetup({ channel: "stable", pipeline_revision: "sha256:abc" })).rejects.toThrow(/not both/);
  });
});
