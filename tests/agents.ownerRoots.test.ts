import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerRoots } from "../src/agents/ownerRoots.js";
import { FunctionService } from "../src/functions/service.js";
import { runWithOwner } from "../src/owner/context.js";
import { ownerScope } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";

const HOST = ownerScope("host");
const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function dir(prefix: string): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  dirs.push(made);
  return made;
}

async function setup(defaultProjectRoot?: (owner: typeof ALICE) => string | undefined) {
  const cwd = await dir("sf-owner-roots-cwd-");
  const store = new MemoryRunStore({ workspaceRoot: await dir("sf-owner-roots-ws-") });
  const roots = new OwnerRoots({ hostOwner: HOST, cwd, store, cacheMs: 0, ...(defaultProjectRoot ? { defaultProjectRoot } : {}) });
  return { cwd, store, roots };
}

describe("OwnerRoots", () => {
  it("gives a root to its one registrant, makes it a shared catalog once the Host owner registers it, and keeps the Host owner's roots", async () => {
    const { cwd, roots } = await setup();
    const own = await dir("sf-owner-roots-own-");
    const shared = await dir("sf-owner-roots-shared-");
    await roots.register(ALICE, own);
    await roots.register(ALICE, shared);
    await expect(roots.register(BOB, shared)).rejects.toMatchObject({ code: "project_root_overlaps" });
    await roots.register(HOST, shared);
    expect(await roots.access(ALICE, own)).toBe("owner");
    expect(await roots.access(BOB, own)).toBe("none");
    expect(await roots.access(HOST, own)).toBe("none");
    for (const owner of [ALICE, HOST]) expect(await roots.access(owner, shared)).toBe("reader");
    expect(await roots.access(BOB, shared)).toBe("none");
    expect(await roots.access(HOST, cwd)).toBe("owner");
    expect(await roots.access(ALICE, cwd)).toBe("reader");
    // Another owner cannot register the Host owner's default root.
    await expect(roots.register(ALICE, cwd)).rejects.toMatchObject({ code: "project_root_overlaps" });
    expect(await roots.access(ALICE, cwd)).toBe("reader");
    expect(await roots.access(HOST, cwd)).toBe("owner");
  });

  it("names the one owner of each root, and lists every owner that owns one", async () => {
    const { cwd, roots } = await setup();
    const own = await dir("sf-owner-roots-of-");
    const shared = await dir("sf-owner-roots-of-shared-");
    const unregistered = await dir("sf-owner-roots-of-none-");
    expect(await roots.owners()).toEqual([HOST]);
    await roots.register(ALICE, own);
    await roots.register(ALICE, shared);
    await roots.register(HOST, shared);
    expect(await roots.ownerOf(own)).toEqual(ALICE);
    expect(await roots.ownerOf(shared)).toBeUndefined();
    expect(await roots.ownerOf(cwd)).toEqual(HOST);
    expect(await roots.ownerOf(unregistered)).toEqual(HOST);
    // A shared root is nobody's.
    expect(await roots.owners()).toEqual([HOST, ALICE]);
  });

  it("reads ownership again when a registration is removed", async () => {
    const { roots } = await setup();
    const shared = await dir("sf-owner-roots-unreg-");
    await roots.register(ALICE, shared);
    await roots.register(HOST, shared);
    expect(await roots.ownerOf(shared)).toBeUndefined();
    // The one registrant left owns it.
    expect(await roots.unregister(HOST, shared)).toBe(true);
    expect(await roots.access(ALICE, shared)).toBe("owner");
    expect(await roots.access(BOB, shared)).toBe("none");
    expect(await roots.owners()).toEqual([HOST, ALICE]);
    // Removing a registration the owner does not have changes nothing.
    expect(await roots.unregister(HOST, shared)).toBe(false);
    expect(await roots.ownerOf(shared)).toEqual(ALICE);
    // With no registrant left, it is the Host owner's, as any unregistered folder.
    expect(await roots.unregister(ALICE, shared)).toBe(true);
    expect(await roots.access(ALICE, shared)).toBe("none");
    expect(await roots.ownerOf(shared)).toEqual(HOST);
    expect(await roots.owners()).toEqual([HOST]);
  });

  it("refuses a named default root another owner registered", async () => {
    const base = await dir("sf-owner-roots-named-");
    const { roots } = await setup((owner) => path.join(base, owner.id === BOB.id ? "alice" : owner.id));
    expect(await roots.defaultRoot(ALICE)).toBe(path.join(base, "alice"));
    await expect(roots.defaultRoot(BOB)).rejects.toMatchObject({ code: "project_root_not_owned" });
    expect(await roots.access(ALICE, path.join(base, "alice"))).toBe("owner");
  });

  it("runs a shared catalog's functions for every owner and lets none of them change it", async () => {
    const { store, roots } = await setup();
    const shared = await dir("sf-owner-roots-fn-");
    await mkdir(path.join(shared, "functions"));
    await writeFile(
      path.join(shared, "functions", "gate.function.yaml"),
      "id: gate\nname: gate\nkind: verification\nsource: |\n  export default async function execute() { return { passed: true }; }\n",
    );
    await roots.register(ALICE, shared);
    await roots.register(HOST, shared);
    const service = new FunctionService({ store: store.functions, rootAccess: (owner, root) => roots.access(owner, root) });
    for (const owner of [ALICE, HOST]) {
      const pins = await runWithOwner(owner, () => service.pinRun(shared, `run-${owner.id}`, ["gate"]));
      expect(pins).toEqual([expect.objectContaining({ functionId: "gate", scopeId: `run-${owner.id}` })]);
      await expect(
        runWithOwner(owner, () => service.create(shared, { id: "other", name: "other", kind: "verification", source: "export default async function execute() { return { passed: true }; }\n" }, { source: "api" })),
      ).rejects.toMatchObject({ code: "function.not_found" });
      await expect(runWithOwner(owner, () => service.delete(shared, "gate"))).rejects.toMatchObject({ code: "function.not_found" });
    }
    // A root of another owner alone is not even readable.
    const alices = await dir("sf-owner-roots-fn-a-");
    await roots.register(ALICE, alices);
    await expect(runWithOwner(BOB, () => service.list(alices))).rejects.toMatchObject({ code: "function.not_found" });
  });
});
