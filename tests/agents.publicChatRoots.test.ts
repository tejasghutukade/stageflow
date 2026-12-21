import type { IncomingMessage, ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRoot } from "../src/agents/projectRoot.js";
import { AgentService } from "../src/agents/service.js";
import { PublicWebChat } from "../src/agents/webChat/publicChat.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import { agentInput, agentsFixture, type AgentsFixture } from "./helpers/agentsHarness.js";

const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");
const SLUG = "sharedslugabcdefgh";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(): Promise<{ fixture: AgentsFixture; rootA: string; rootB: string }> {
  const fixture = await agentsFixture();
  cleanups.push(() => fixture.cleanup());
  const rootA = await mkdtemp(path.join(tmpdir(), "sf-chat-roots-a-"));
  const rootB = await mkdtemp(path.join(tmpdir(), "sf-chat-roots-b-"));
  cleanups.push(async () => {
    await chmod(path.join(rootA, "agents"), 0o755).catch(() => undefined);
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  });
  await mkdir(path.join(rootA, "agents"));
  await mkdir(path.join(rootB, "agents"));
  return { fixture, rootA, rootB };
}

async function liveAgent(fixture: AgentsFixture, owner: OwnerScope, root: string, id: string, webChat: Record<string, unknown>) {
  await runWithOwner(owner, async () => {
    await fixture.service.create(root, agentInput(id, { web_chat: { enabled: true, ...webChat } }), { source: "console" });
    await fixture.service.setEnabled(root, id, true, { source: "console" });
  });
}

/** GET /api/public/chat/<slug>: the agent's name, or the status the surface answered. */
async function info(chat: PublicWebChat, slug: string): Promise<{ status: number; body: Record<string, any> }> {
  let status = 0;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader: () => undefined,
    writeHead(code: number) {
      status = code;
      res.headersSent = true;
    },
    end(chunk?: string) {
      if (chunk) text += chunk;
      res.writableEnded = true;
    },
  };
  const req = { headers: { host: "chat.example" }, method: "GET", url: `/api/public/chat/${slug}`, socket: { remoteAddress: "127.0.0.1" } };
  await chat.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse, "GET", `/api/public/chat/${slug}`);
  return { status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

function surface(fixture: AgentsFixture, roots: () => Promise<AgentRoot[]>, extra: Partial<ConstructorParameters<typeof PublicWebChat>[0]> = {}) {
  const clock = { now: 1_000_000 };
  const chat = new PublicWebChat({ service: fixture.service, chat: {} as never, roots, now: () => clock.now, ...extra });
  return { chat, advance: () => void (clock.now += 1_100) };
}

describe("public web chat across several owners' agent roots", () => {
  it("keeps a link held by its switched-off or archived agent: another owner's copy never takes it over", async () => {
    const { fixture, rootA, rootB } = await setup();
    await liveAgent(fixture, ALICE, rootA, "helper", { slug: SLUG });
    const { chat, advance } = surface(fixture, async () => [{ owner: ALICE, projectRoot: rootA }, { owner: BOB, projectRoot: rootB }]);
    expect((await info(chat, SLUG)).body.agent.name).toBe("Agent helper");

    await runWithOwner(ALICE, () => fixture.service.setEnabled(rootA, "helper", false, { source: "console" }));
    await liveAgent(fixture, BOB, rootB, "copycat", { slug: SLUG });
    advance();
    expect(await info(chat, SLUG)).toMatchObject({ status: 404, body: { code: "web_chat.unavailable" } });

    await runWithOwner(ALICE, () => fixture.service.archive(rootA, "helper"));
    advance();
    expect(await info(chat, SLUG)).toMatchObject({ status: 404, body: { code: "web_chat.unavailable" } });
  });

  it("keeps an unreadable root's last links, so its slug never falls to another owner's copy", async () => {
    const { fixture, rootA, rootB } = await setup();
    await liveAgent(fixture, ALICE, rootA, "helper", { slug: SLUG });
    const errors: string[] = [];
    const { chat, advance } = surface(fixture, async () => [{ owner: ALICE, projectRoot: rootA }, { owner: BOB, projectRoot: rootB }], {
      logError: (message) => void errors.push(message),
    });
    expect((await info(chat, SLUG)).status).toBe(200);

    await liveAgent(fixture, BOB, rootB, "copycat", { slug: SLUG });
    await chmod(path.join(rootA, "agents"), 0o000);
    advance();
    expect(await info(chat, SLUG)).toMatchObject({ status: 404, body: { code: "web_chat.unavailable" } });
    expect(errors.some((message) => message.includes("could not read an agent root"))).toBe(true);
  });

  it("blocks other owners' links while a root that was never read cannot be read", async () => {
    const { fixture, rootA, rootB } = await setup();
    await liveAgent(fixture, ALICE, rootA, "helper", { slug: SLUG });
    await liveAgent(fixture, BOB, rootB, "copycat", { slug: SLUG });
    const ownSlug = "bobsownslugabcdefg";
    await liveAgent(fixture, BOB, rootB, "own", { slug: ownSlug });
    await chmod(path.join(rootA, "agents"), 0o000);
    const { chat, advance } = surface(fixture, async () => [{ owner: ALICE, projectRoot: rootA }, { owner: BOB, projectRoot: rootB }], {
      logError: () => undefined,
    });
    expect((await info(chat, SLUG)).status).toBe(404);
    expect((await info(chat, ownSlug)).status).toBe(404);

    await chmod(path.join(rootA, "agents"), 0o755);
    advance();
    expect((await info(chat, ownSlug)).status).toBe(200);
    expect((await info(chat, SLUG)).status).toBe(404);
  });

  it("serves the last index when the root list cannot be read, and does not read a failing list on every request", async () => {
    const { fixture, rootA } = await setup();
    await liveAgent(fixture, ALICE, rootA, "helper", { slug: SLUG });
    let fail = false;
    let reads = 0;
    const roots = async () => {
      reads += 1;
      if (fail) throw new Error("registry down");
      return [{ owner: ALICE, projectRoot: rootA }];
    };
    const { chat, advance } = surface(fixture, roots, { logError: () => undefined });
    expect((await info(chat, SLUG)).status).toBe(200);
    fail = true;
    advance();
    expect((await info(chat, SLUG)).status).toBe(200);

    const cold = surface(fixture, roots, { logError: () => undefined });
    reads = 0;
    expect(await info(cold.chat, SLUG)).toMatchObject({ status: 500, body: { code: "web_chat.failed" } });
    expect((await info(cold.chat, SLUG)).status).toBe(500);
    expect(reads).toBe(1);
    fail = false;
    cold.advance();
    expect((await info(cold.chat, SLUG)).status).toBe(200);
  });

  it("refuses authenticated web chat for an agent outside the identity owner's scope", async () => {
    const { fixture, rootA, rootB } = await setup();
    const hostSlug = "hostownerslugabcde";
    await liveAgent(fixture, LOCAL_OWNER, rootB, "host", { slug: hostSlug, access: "authenticated" });
    await liveAgent(fixture, ALICE, rootA, "helper", { slug: SLUG, access: "authenticated" });
    const { chat } = surface(fixture, async () => [{ owner: LOCAL_OWNER, projectRoot: rootB }, { owner: ALICE, projectRoot: rootA }], {
      identityOwner: LOCAL_OWNER,
      consumerAuthorization: {} as never,
    });
    expect(await info(chat, hostSlug)).toMatchObject({ status: 200, body: { agent: { name: "Agent host" } } });
    expect(await info(chat, SLUG)).toMatchObject({ status: 503, body: { code: "identity.setup_required" } });
  });

  it("syncs a directory two owners both serve for each of them", async () => {
    const { fixture, rootA } = await setup();
    // Stamps trusted at once, so a sync that only checks the directory's stamp would skip the second owner.
    const service = new AgentService({ owner: LOCAL_OWNER, store: fixture.store, treeTrustMs: 0 });
    await runWithOwner(ALICE, () => service.create(rootA, agentInput("helper"), { source: "console" }));
    expect((await runWithOwner(ALICE, () => service.list(rootA))).map((agent) => agent.id)).toEqual(["helper"]);
    expect((await runWithOwner(BOB, () => service.list(rootA))).map((agent) => agent.id)).toEqual(["helper"]);
  });
});
