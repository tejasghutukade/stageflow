import { access, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryIdentityStore } from "../src/identity/memoryStore.js";
import { ownerIdentityHome } from "../src/identity/ownerIdentities.js";
import { MemoryIdentitySettingsStore } from "../src/identity/runtime.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  caller,
  HOST_OWNER,
  memoryStores,
  ownerAgent,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
  visitor,
} from "./helpers/multiOwnerHost.js";

const exists = (file: string) => access(file).then(() => true, () => false);

afterEach(async () => {
  await runCleanups();
  await rm(ownerIdentityHome(globalStageflowHome(), ALICE, HOST_OWNER), { recursive: true, force: true });
});

describe("consumer identity on injected stores (createHost({ stores: { identity } }))", () => {
  it("keeps an owner's identity settings and database in the stores, and has them on again after a restart", async () => {
    const agents = new MemoryAgentStore();
    const timers = new MemoryTimerStore();
    const identity = { store: new MemoryIdentityStore(), settings: new MemoryIdentitySettingsStore() };
    const stores = { ...memoryStores(await scratch("sf-ident-stores-ws-"), agents, timers), identity };
    const start = async () =>
      startHost(await project("sf-ident-stores-host-"), agents, timers, { resolveOwner, stores, agentDefinitions: "store" });

    const first = await start();
    const asAlice = caller(first, ALICE);
    const root = await project("sf-ident-stores-a-");
    const slug = await ownerAgent(first, ALICE, root, { web_chat: { enabled: true, access: "authenticated" } });
    expect((await asAlice("POST", "/api/identity/setup/enable", {})).body.enabled).toBe(true);
    expect((await identity.settings.get(ALICE))?.enabled).toBe(true);
    expect(await exists(path.join(ownerIdentityHome(globalStageflowHome(), ALICE, HOST_OWNER), "identity"))).toBe(false);
    await first.close();

    // A new Host on the same stores and a fresh disk: Alice's identity is on from its first request.
    const second = await start();
    expect((await visitor(second)(slug, "/threads")).text).not.toContain("identity.setup_required");
    expect((await caller(second, ALICE)("GET", "/api/identity/setup")).body.enabled).toBe(true);
    expect((await caller(second, ALICE)("POST", "/api/identity/setup/disable", {})).body.enabled).toBe(false);
    expect((await identity.settings.get(ALICE))?.enabled).toBe(false);
  });
});
