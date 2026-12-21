import { access, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownerIdentityHome } from "../src/identity/ownerIdentities.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  caller,
  HOST_OWNER,
  ownerAgent,
  project,
  resolveOwner,
  runCleanups,
  startHost,
  visitor,
} from "./helpers/multiOwnerHost.js";

const exists = (file: string) => access(file).then(() => true, () => false);

afterEach(async () => {
  await runCleanups();
  // Identity settings live under the test's $STAGEFLOW_HOME, shared by this file's tests.
  for (const owner of [ALICE, BOB]) await rm(ownerIdentityHome(globalStageflowHome(), owner, HOST_OWNER), { recursive: true, force: true });
  await rm(path.join(globalStageflowHome(), "identity"), { recursive: true, force: true });
});

async function identityHost() {
  const host = await startHost(await project("sf-ident-host-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
  return { host, rootA: await project("sf-ident-a-"), rootB: await project("sf-ident-b-"), asHost: caller(host, HOST_OWNER), asAlice: caller(host, ALICE), asBob: caller(host, BOB) };
}

describe("consumer identity on an embedded Host serving several owners", () => {
  it("lets each owner switch its own identity on, kept apart from every other owner's", async () => {
    const { asHost, asAlice, asBob } = await identityHost();
    const enabled = await asAlice("POST", "/api/identity/setup/enable", {});
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    expect(enabled.body.enabled).toBe(true);
    expect((await asAlice("GET", "/api/identity/setup")).body.enabled).toBe(true);
    expect((await asBob("GET", "/api/identity/setup")).body.enabled).toBe(false);
    expect((await asHost("GET", "/api/identity/setup")).body.enabled).toBe(false);
    // Alice's settings and database are hers; the Host owner's place is untouched.
    expect(await exists(path.join(ownerIdentityHome(globalStageflowHome(), ALICE, HOST_OWNER), "identity", "settings.json"))).toBe(true);
    expect(await exists(path.join(globalStageflowHome(), "identity", "settings.json"))).toBe(false);
    // Consumer identity routes answer for the owner that switched it on only.
    expect((await asBob("GET", "/api/identity/accounts")).body.code).toBe("identity.setup_required");
    expect((await asAlice("GET", "/api/identity/accounts")).body.code).not.toBe("identity.setup_required");
  });

  it("serves an owner's authenticated web chat with that owner's identity, and no other owner's", async () => {
    const { host, rootA, rootB, asAlice } = await identityHost();
    const authenticated = { web_chat: { enabled: true, access: "authenticated" } };
    const slugA = await ownerAgent(host, ALICE, rootA, authenticated);
    const slugB = await ownerAgent(host, BOB, rootB, authenticated);
    const pub = visitor(host);
    const before = await pub(slugA, "/threads");
    expect(before.text).toContain("identity.setup_required");
    expect((await asAlice("POST", "/api/identity/setup/enable", {})).status).toBe(200);
    // Alice's agent now asks the visitor to sign in instead; Bob, who has no identity, still cannot serve his.
    const after = await pub(slugA, "/threads");
    expect(after.text).not.toContain("identity.setup_required");
    expect((await pub(slugB, "/threads")).text).toContain("identity.setup_required");
  });

  it("keeps a plain local Host's identity where it was", async () => {
    const host = await startHost(await project("sf-ident-local-"), new MemoryAgentStore(), new MemoryTimerStore());
    const call = caller(host);
    expect((await call("POST", "/api/identity/setup/enable", {})).body.enabled).toBe(true);
    expect(await exists(path.join(globalStageflowHome(), "identity", "settings.json"))).toBe(true);
  });
});
