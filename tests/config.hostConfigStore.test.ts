import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentProjectKey } from "../src/agents/store.js";
import { createFileHostConfigStore } from "../src/config/fileHostConfigStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { defineHostConfigStoreConformance } from "../src/conformance/hostConfigStoreConformance.js";
import { ownerScope, LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { ownerSecretsDirName } from "../src/secrets/fileSecretSource.js";

const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-host-config-"));
  dirs.push(dir);
  return dir;
}

async function files(extra: Record<string, string> = {}) {
  const home = await scratch();
  const cwd = await scratch();
  const env = { STAGEFLOW_HOME: home, ...extra };
  return { home, cwd, store: createFileHostConfigStore({ cwd, env }) };
}

defineHostConfigStoreConformance("memory", () => ({
  store: new MemoryHostConfigStore(), owner: ALICE, otherOwner: BOB, projectKey: "0123456789abcdef",
}));

defineHostConfigStoreConformance("files, the local owner and another", async () => {
  const { store, cwd } = await files();
  return { store, owner: LOCAL_OWNER, otherOwner: BOB, projectKey: agentProjectKey(cwd) };
});

defineHostConfigStoreConformance("files, two other owners", async () => {
  const { store, cwd } = await files();
  return { store, owner: ALICE, otherOwner: BOB, projectKey: agentProjectKey(cwd) };
});

describe("the file host config store keeps today's files", () => {
  it("writes each key to the local owner's file, with its mode", async () => {
    const { home, cwd, store } = await files();
    const projectKey = agentProjectKey(cwd);
    const expected: Array<[Parameters<typeof store.put>[1], string]> = [
      ["connections", path.join(home, "connections.yaml")],
      ["a2a", path.join(home, "a2a.yaml")],
      ["mcp", path.join(home, "mcp", ".mcp.json")],
      [`email-accounts:${projectKey}`, path.join(cwd, ".stageflow", "email-accounts.json")],
    ];
    for (const [key, file] of expected) {
      await store.put(LOCAL_OWNER, key, `${key}\n`, { expected: undefined });
      expect(await readFile(file, "utf8")).toBe(`${key}\n`);
    }
    for (const [, file] of expected.slice(2)) expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("writes another owner's files under owners/<digest>", async () => {
    const { home, store } = await files();
    const owned = path.join(home, "owners", ownerSecretsDirName(ALICE));
    for (const [key, file] of [["connections", "connections.yaml"], ["a2a", "a2a.yaml"], ["mcp", "mcp/.mcp.json"]] as const) {
      await store.put(ALICE, key, key, { expected: undefined });
      expect(await readFile(path.join(owned, file), "utf8")).toBe(key);
    }
  });

  it("follows project files, STAGEFLOW_CONNECTIONS_FILE and STAGEFLOW_A2A_CONFIG", async () => {
    const { home, cwd, store } = await files();
    await writeFile(path.join(cwd, "connections.yaml"), "project connections");
    await writeFile(path.join(cwd, "a2a.yaml"), "project a2a");
    expect(await store.get(LOCAL_OWNER, "connections")).toBe("project connections");
    expect(await store.get(LOCAL_OWNER, "a2a")).toBe("project a2a");
    await store.put(LOCAL_OWNER, "a2a", "changed", { expected: "project a2a" });
    expect(await readFile(path.join(cwd, "a2a.yaml"), "utf8")).toBe("changed");
    await mkdir(path.join(home, "x"));
    const overridden = createFileHostConfigStore({
      cwd,
      env: { STAGEFLOW_HOME: home, STAGEFLOW_CONNECTIONS_FILE: path.join(home, "x", "c.yaml"), STAGEFLOW_A2A_CONFIG: path.join(home, "x", "a.yaml") },
    });
    await overridden.put(LOCAL_OWNER, "connections", "c", { expected: undefined });
    await overridden.put(LOCAL_OWNER, "a2a", "a", { expected: undefined });
    expect(await readFile(path.join(home, "x", "c.yaml"), "utf8")).toBe("c");
    expect(await readFile(path.join(home, "x", "a.yaml"), "utf8")).toBe("a");
  });

  it("keeps the Host owner's a2a.yaml and email accounts where the Host always had them", async () => {
    const home = await scratch();
    const cwd = await scratch();
    const store = createFileHostConfigStore({ cwd, env: { STAGEFLOW_HOME: home }, hostOwner: ALICE });
    await store.put(ALICE, "a2a", "a", { expected: undefined });
    await store.put(ALICE, `email-accounts:${agentProjectKey(cwd)}`, "e", { expected: undefined });
    expect(await readFile(path.join(home, "a2a.yaml"), "utf8")).toBe("a");
    expect(await readFile(path.join(cwd, ".stageflow", "email-accounts.json"), "utf8")).toBe("e");
  });
});
