import { access, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentInboundOwnerKey } from "../src/agents/communications/inboundPath.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { channelProviders, registerChannelProvider } from "../src/channels/providers.js";
import { createTelegramProvider } from "../src/channels/providers/telegram.js";
import { ownerConnectionsFile } from "../src/channels/registry.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import type { OwnerScope } from "../src/owner/ownerScope.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  caller,
  HOST_OWNER,
  ownerAgent,
  poll,
  project,
  resolveOwner,
  runCleanups,
  startHost,
} from "./helpers/multiOwnerHost.js";

const exists = (file: string) => access(file).then(() => true, () => false);

/** Telegram's API, answered here: every call is recorded and none leaves the machine. */
const telegramCalls: Array<{ url: string; body: string }> = [];
const realTelegram = channelProviders().find((provider) => provider.id === "telegram")!;

afterEach(async () => {
  await runCleanups();
  registerChannelProvider(realTelegram);
  // Connections files live under the test's $STAGEFLOW_HOME, shared by this file's tests.
  for (const owner of [ALICE, BOB]) await rm(path.dirname(ownerConnectionsFile(owner)), { recursive: true, force: true });
  await rm(path.join(globalStageflowHome(), "connections.yaml"), { force: true });
  telegramCalls.length = 0;
});

function fakeTelegram(): void {
  const fake: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    telegramCalls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    const result = url.endsWith("/getMe") ? { id: 1, username: "test_bot" } : { message_id: 7 };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  registerChannelProvider(createTelegramProvider({ fetch: fake }));
}

const connection = (token: string, inbound: string) => ({
  provider: "telegram",
  id: "tg",
  secrets: { botToken: token, inboundSecret: inbound },
});

function telegramUpdate(text: string, id = 1) {
  return JSON.stringify({ update_id: id, message: { message_id: id, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text } });
}

async function channelsHost() {
  fakeTelegram();
  const hostRoot = await project("sf-chan-host-");
  const host = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner });
  return { host, rootA: await project("sf-chan-a-"), rootB: await project("sf-chan-b-"), asHost: caller(host, HOST_OWNER), asAlice: caller(host, ALICE), asBob: caller(host, BOB) };
}

describe("channels on an embedded Host serving several owners", () => {
  it("keeps each owner's connections and their secrets to that owner", async () => {
    const { asHost, asAlice, asBob } = await channelsHost();
    expect((await asAlice("POST", "/api/connections", connection("111:alice-token", "alice-inbound"))).status).toBeLessThan(300);
    const ids = async (call: typeof asAlice) => ((await call("GET", "/api/connections")).body.connections as Array<{ id: string }>).map((c) => c.id);
    expect(await ids(asAlice)).toEqual(["tg"]);
    expect(await ids(asBob)).toEqual([]);
    expect(await ids(asHost)).toEqual([]);
    // The same id for another owner is another connection.
    expect((await asBob("POST", "/api/connections", connection("222:bob-token", "bob-inbound"))).status).toBeLessThan(300);
    expect(await ids(asHost)).toEqual([]);

    const aliceFile = await readFile(ownerConnectionsFile(ALICE), "utf8");
    expect(aliceFile).toContain("store:");
    expect(aliceFile).not.toContain("alice-token");
    expect(await readFile(ownerConnectionsFile(BOB), "utf8")).toContain("id: tg");
    expect(await exists(path.join(globalStageflowHome(), "connections.yaml"))).toBe(false);
    // Bob removes his; Alice's stays.
    expect((await asBob("DELETE", "/api/connections/tg")).status).toBeLessThan(300);
    expect(await ids(asAlice)).toEqual(["tg"]);
  });

  it("routes each owner's agent webhooks to its own agent and answers on its own connection", async () => {
    const { host, rootA, rootB, asAlice, asBob } = await channelsHost();
    expect((await asAlice("POST", "/api/connections", connection("111:alice-token", "alice-inbound"))).status).toBeLessThan(300);
    expect((await asBob("POST", "/api/connections", connection("222:bob-token", "bob-inbound"))).status).toBeLessThan(300);
    const channel = { channel: { connection_id: "tg", allow_from: ["*"] } };
    await ownerAgent(host, ALICE, rootA, channel);
    await ownerAgent(host, BOB, rootB, channel);

    const deliver = (owner: OwnerScope | undefined, secret: string, text: string, id: number) =>
      fetch(`${host.url}/api/agent-inbound/${owner ? `${agentInboundOwnerKey(owner)}/` : ""}tg`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
        body: telegramUpdate(text, id),
      });
    // The Host owner has no "tg" connection, and Bob's webhook checks Bob's secret.
    expect((await deliver(undefined, "alice-inbound", "hi", 1)).status).toBe(404);
    expect((await deliver(BOB, "alice-inbound", "hi", 2)).status).toBe(401);
    const accepted = await deliver(ALICE, "alice-inbound", "hello alice", 3);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true });

    // Alice's agent answers with Alice's bot, and the session is Alice's only.
    await poll(async () => telegramCalls.some((call) => call.url.endsWith("/sendMessage")), "Alice's reply is sent");
    const sends = telegramCalls.filter((call) => call.url.endsWith("/sendMessage"));
    expect(sends.every((call) => call.url.includes("bot111:alice-token/"))).toBe(true);
    expect(sends.some((call) => call.url.includes("bob-token"))).toBe(false);
    const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
    const sessions = await asAlice("GET", `/api/agents/sessions${at(rootA)}`);
    expect(JSON.stringify(sessions.body)).toContain("helper");
    expect(JSON.stringify((await asBob("GET", `/api/agents/sessions${at(rootB)}`)).body)).not.toContain("hello alice");

    // Each owner is told its own webhook URL.
    const status = await asAlice("GET", `/api/agents/helper/channel${at(rootA)}`);
    expect(status.body.inboundPath).toBe(`/api/agent-inbound/${agentInboundOwnerKey(ALICE)}/tg`);
  });

  it("keeps a plain local Host's connections and webhook URL as they were", async () => {
    fakeTelegram();
    const hostRoot = await project("sf-chan-local-");
    const host = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore());
    const call = caller(host);
    expect((await call("POST", "/api/connections", connection("333:local-token", "local-inbound"))).status).toBeLessThan(300);
    expect(await readFile(path.join(globalStageflowHome(), "connections.yaml"), "utf8")).toContain("id: tg");
    expect((await call("POST", "/api/agents", { definition: { id: "helper", name: "Helper", instructions: "Answer briefly.", model: { id: "faux-embedded/agent-model" }, channel: { connection_id: "tg", allow_from: ["*"] } } })).status).toBe(201);
    expect((await call("POST", "/api/agents/helper/enable")).status).toBe(200);
    const response = await fetch(`${host.url}/api/agent-inbound/tg`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "local-inbound" },
      body: telegramUpdate("hello local"),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    await poll(async () => telegramCalls.some((entry) => entry.url.includes("bot333:local-token/sendMessage")), "the local reply is sent");
    expect((await call("GET", "/api/agents/helper/channel")).body.inboundPath).toBe("/api/agent-inbound/tg");
  });
});
