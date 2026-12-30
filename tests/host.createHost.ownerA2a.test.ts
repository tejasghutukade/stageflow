import { access, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownerA2aBasePath, ownerA2aConfigFile } from "../src/a2a/ownerEndpoints.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { ChannelSecretStore } from "../src/channels/secretStore.js";
import { globalCredentialRoot, globalStageflowHome } from "../src/project/globalHome.js";
import { createFileSecretSource } from "../src/secrets/fileSecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  caller,
  HOST_OWNER,
  project,
  resolveOwner,
  runCleanups,
  startHost,
} from "./helpers/multiOwnerHost.js";

const exists = (file: string) => access(file).then(() => true, () => false);

afterEach(async () => {
  await runCleanups();
  for (const owner of [ALICE, BOB]) await rm(path.dirname(ownerA2aConfigFile(globalStageflowHome(), owner)), { recursive: true, force: true });
});

async function a2aHost() {
  const host = await startHost(await project("sf-a2a-host-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
  const asAlice = caller(host, ALICE);
  const asBob = caller(host, BOB);
  // An owner's endpoint is served once it owns a root.
  expect((await asAlice("POST", "/api/projects", { project_root: await project("sf-a2a-a-") })).status).toBe(200);
  expect((await asBob("POST", "/api/projects", { project_root: await project("sf-a2a-b-") })).status).toBe(200);
  return { host, asHost: caller(host, HOST_OWNER), asAlice, asBob, origin: new URL(host.url).origin };
}

const card = (url: string, token: string) => fetch(url, { headers: { authorization: `Bearer ${token}` } });

describe("A2A on an embedded Host serving several owners", () => {
  it("gives each owner its own endpoint, callers and caller tokens", async () => {
    const { host, asHost, asAlice, asBob, origin } = await a2aHost();
    const enabled = await asAlice("POST", "/api/a2a/enable", { public_url: origin });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    expect(enabled.body.agentCardUrl).toBe(`${origin}${ownerA2aBasePath(ALICE)}/.well-known/agent-card.json`);
    expect((await asBob("POST", "/api/a2a/enable", { public_url: origin })).status).toBe(200);

    const aliceCaller = await asAlice("POST", "/api/a2a/callers", { id: "acme" });
    expect(aliceCaller.status, JSON.stringify(aliceCaller.body)).toBe(201);
    const bobCaller = await asBob("POST", "/api/a2a/callers", { id: "acme" });
    expect(bobCaller.status).toBe(201);
    const aliceToken = aliceCaller.body.token as string;
    const bobToken = bobCaller.body.token as string;
    expect(aliceToken).not.toBe(bobToken);
    expect((await asHost("GET", "/api/a2a/callers")).body.callers).toEqual([]);

    // Each owner's caller reaches that owner's endpoint only.
    const aliceCard = `${host.url}${ownerA2aBasePath(ALICE)}/.well-known/agent-card.json`;
    const served = await card(aliceCard, aliceToken);
    expect(served.status).toBe(200);
    expect(JSON.stringify(await served.json())).toContain(`${ownerA2aBasePath(ALICE)}/a2a`);
    expect((await card(aliceCard, bobToken)).status).toBe(401);
    expect((await card(`${host.url}${ownerA2aBasePath(BOB)}/.well-known/agent-card.json`, bobToken)).status).toBe(200);
    // The Host owner's endpoint is not turned on, and knows neither caller.
    expect((await card(`${host.url}/.well-known/agent-card.json`, aliceToken)).status).toBe(404);
    expect((await card(`${host.url}/a2a-owners/${"0".repeat(32)}/.well-known/agent-card.json`, aliceToken)).status).toBe(404);

    // Configuration and token digests are each owner's own.
    expect(await readFile(ownerA2aConfigFile(globalStageflowHome(), ALICE), "utf8")).toContain("acme");
    expect(await exists(path.join(globalStageflowHome(), "a2a.yaml"))).toBe(false);
    const secrets = createFileSecretSource({ credentialRoot: globalCredentialRoot(), home: globalStageflowHome() });
    expect((await new ChannelSecretStore(secrets, ALICE).list()).some((name) => name.startsWith("a2a-caller."))).toBe(true);
    expect((await new ChannelSecretStore(secrets, HOST_OWNER).list()).some((name) => name.startsWith("a2a-caller."))).toBe(false);

    // Revoking Bob's caller leaves Alice's.
    expect((await asBob("DELETE", "/api/a2a/callers/acme")).status).toBe(200);
    expect((await card(aliceCard, aliceToken)).status).toBe(200);
  });
});
