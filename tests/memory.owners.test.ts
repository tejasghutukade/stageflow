import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryHost, inspectMemorySync, ownerMemoriesDir } from "../src/memory/host.js";
import { agentMemoryIssues } from "../src/memory/agentIssues.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";

const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");
const homes: string[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-memory-owners-"));
  homes.push(dir);
  return dir;
}

describe("memories per owner", () => {
  it("keeps the local owner's memories in the memories folder and every other owner's in its own", async () => {
    const dir = await home();
    expect(ownerMemoriesDir(dir, LOCAL_OWNER)).toBe(path.join(dir, "memories"));
    expect(ownerMemoriesDir(dir, ALICE)).toBe(path.join(dir, "memories", ".owners", "alice"));
    const host = createMemoryHost(dir);
    await host.create({ id: "notes", description: "local" });
    await runWithOwner(ALICE, () => host.create({ id: "notes", description: "alice" }));
    await runWithOwner(ALICE, () => host.addCard("notes", "k", "alice card"));
    expect((await readdir(path.join(dir, "memories"))).sort()).toEqual([".owners", "notes"]);

    // The local owner's list never shows the other owners' folder; each owner sees its own memory.
    expect((await host.list()).map((m) => m.description)).toEqual(["local"]);
    expect((await runWithOwner(ALICE, () => host.list())).map((m) => m.description)).toEqual(["alice"]);
    expect(await runWithOwner(BOB, () => host.list())).toEqual([]);
    await expect(runWithOwner(BOB, () => host.readCard("notes", "k"))).rejects.toMatchObject({ code: "MEMORY_NOT_FOUND" });
    await expect(host.readCard("notes", "k")).rejects.toMatchObject({ code: "MEMORY_CARD_NOT_FOUND" });

    expect(inspectMemorySync(dir, "notes", ALICE).ok).toBe(true);
    expect(inspectMemorySync(dir, "notes", BOB)).toEqual({ ok: false, code: "MEMORY_NOT_FOUND" });
    expect(agentMemoryIssues(["notes"], { STAGEFLOW_HOME: dir }, BOB)).toEqual([expect.objectContaining({ code: "agent.memory_unavailable" })]);
    expect(agentMemoryIssues(["notes"], { STAGEFLOW_HOME: dir }, ALICE)).toEqual([]);
  });

  it("acts for a fixed owner when given one", async () => {
    const dir = await home();
    const forAlice = createMemoryHost(dir, () => ALICE);
    await forAlice.create({ id: "pinned", description: "alice" });
    expect(await runWithOwner(BOB, () => forAlice.list())).toEqual([expect.objectContaining({ id: "pinned" })]);
    expect(await createMemoryHost(dir).list()).toEqual([]);
  });
});
