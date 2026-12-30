import { createHmac } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownerA2aBasePath, ownerA2aConfigFile } from "../src/a2a/ownerEndpoints.js";
import { agentInboundOwnerKey } from "../src/agents/communications/inboundPath.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { channelProviders, registerChannelProvider } from "../src/channels/providers.js";
import { createTelegramProvider } from "../src/channels/providers/telegram.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { CreateHostError } from "../src/host/index.js";
import type { OwnerScope } from "../src/owner/ownerScope.js";
import { globalCredentialRoot, globalStageflowHome } from "../src/project/globalHome.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, BOB, caller, HOST_OWNER, OWNER_HEADER, ownerAgent, poll, project, resolveOwner, runCleanups, startHost } from "./helpers/multiOwnerHost.js";
import { startOrderApiFixture } from "./helpers/orderApiFixture.js";
import { withEnv } from "./helpers/withEnv.js";

const OWNERS = [ALICE, BOB];

/** Telegram's API, answered here: no call leaves the machine. */
const telegramCalls: string[] = [];
const realTelegram = channelProviders().find((provider) => provider.id === "telegram")!;
const fakeTelegram: typeof fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  telegramCalls.push(url);
  return Response.json({ ok: true, result: url.endsWith("/getMe") ? { id: 1, username: "test_bot" } : { message_id: 7 } });
};

afterEach(async () => {
  await runCleanups();
  registerChannelProvider(realTelegram);
  for (const owner of OWNERS) await rm(path.dirname(ownerA2aConfigFile(globalStageflowHome(), owner)), { recursive: true, force: true });
});

async function filesUnder(...roots: string[]): Promise<string[]> {
  const found = await Promise.all(roots.map(async (root) =>
    (await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))));
  return [...new Set(found.flat())];
}

const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;
const secretsOf = (owner: OwnerScope) => ({
  bot: `111:${owner.id}-bot-token-value`,
  inbound: `${owner.id}-inbound-value`,
  hook: `${owner.id}-hook-secret-value`,
  mcp: `${owner.id}-mcp-secret-value`,
});

describe("createHost({ secrets })", () => {
  it("sets and uses every kind of secret for two owners, and writes none to disk", async () => {
    await withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0", STAGEFLOW_IDENTITY_ALLOW_LOOPBACK: "1", STAGEFLOW_WORKSPACE_ID: "w" }, async () => {
      registerChannelProvider(createTelegramProvider({ fetch: fakeTelegram }));
      const secrets = new MemorySecretSource();
      const hostRoot = await project("sf-secrets-host-");
      const host = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, secrets });
      const roots = new Map<string, string>();
      const tokens = new Map<string, string>();
      const values: string[] = [];

      for (const owner of OWNERS) {
        const call = caller(host, owner);
        const mine = secretsOf(owner);
        const root = await project("sf-secrets-owner-");
        roots.set(owner.id, root);
        await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n  triggers: [triggers]\n");
        for (const dir of ["pipelines", "tasks"]) await mkdir(path.join(root, dir));
        await writeFile(path.join(root, "pipelines", "hello.pipeline.yaml"), "id: hello\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Say hello.\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n");
        await writeFile(path.join(root, "tasks", "work.task.yaml"), "id: work\ngoal: Do the work.\n");
        const ok = async (method: string, route: string, body?: unknown) => {
          const answer = await call(method, route, body);
          expect(answer.status, `${route} ${JSON.stringify(answer.body)}`).toBeLessThan(300);
          for (const value of [mine.bot, mine.inbound, mine.hook, mine.mcp]) expect(JSON.stringify(answer.body)).not.toContain(value);
          return answer.body;
        };
        await ok("POST", "/api/connections", { provider: "telegram", id: "tg", secrets: { botToken: mine.bot, inboundSecret: mine.inbound } });
        await ownerAgent(host, owner, root, { channel: { connection_id: "tg", allow_from: ["*"] } });
        await ok("POST", "/api/triggers", {
          project_root: root, directory: "triggers", id: "hook", pipeline: "hello", task: "work", kind: "event",
          event: { source: "webhook", config: { header: "x-signature" } }, secret: mine.hook,
        });
        await ok("POST", "/api/a2a/enable", { public_url: new URL(host.url).origin });
        tokens.set(owner.id, (await ok("POST", "/api/a2a/callers", { id: "acme" })).token);
        await ok("PUT", "/api/mcp-secrets/SHARED_NAME", { value: mine.mcp });

        const orders = await startOrderApiFixture({ credential: `${owner.id}-order-credential` });
        try {
          await ok("POST", "/api/identity/setup/enable", {});
          await ok("POST", "/api/identity/setup/orders", { endpoint: orders.url, audience: "orders-api", credential: `${owner.id}-order-credential` });
          expect(await ok("POST", "/api/identity/setup/orders/test", { orderId: "order-a" })).toMatchObject({ ok: true, signingVerified: true });
        } finally {
          await orders.close();
        }
        values.push(mine.bot, mine.inbound, mine.hook, mine.mcp, tokens.get(owner.id)!, `${owner.id}-order-credential`);
      }

      for (const [owner, other] of [[ALICE, BOB], [BOB, ALICE]] as const) {
        const root = roots.get(owner.id)!;
        const deliver = (secret: string) => {
          const body = JSON.stringify({ action: "opened" });
          return fetch(`${host.url}/api/triggers/hook/webhook${at(root)}`, {
            method: "POST",
            headers: { "content-type": "application/json", [OWNER_HEADER]: other.id, "x-signature": createHmac("sha256", secret).update(body).digest("hex") },
            body,
          });
        };
        expect((await deliver(secretsOf(other).hook)).status).toBe(401);
        const fired = await deliver(secretsOf(owner).hook);
        expect(fired.status, await fired.text()).toBe(201);

        const inbound = (secret: string) => fetch(`${host.url}/api/agent-inbound/${agentInboundOwnerKey(owner)}/tg`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
          body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text: "hi" } }),
        });
        expect((await inbound(secretsOf(other).inbound)).status).toBe(401);
        expect((await inbound(secretsOf(owner).inbound)).status).toBe(200);
        await poll(async () => telegramCalls.some((url) => url.endsWith("/sendMessage") && url.includes(`bot${secretsOf(owner).bot}/`)), "the reply is sent with the owner's bot");

        const card = (token: string) => fetch(`${host.url}${ownerA2aBasePath(owner)}/.well-known/agent-card.json`, { headers: { authorization: `Bearer ${token}` } });
        expect((await card(tokens.get(owner.id)!)).status).toBe(200);
        expect((await card(tokens.get(other.id)!)).status).toBe(401);

        expect((await caller(host, owner)("GET", "/api/mcp-secrets")).body.secrets).toEqual([{ name: "SHARED_NAME", usedBy: [] }]);
        expect(await secrets.get(owner, "mcp", "SHARED_NAME")).toBe(secretsOf(owner).mcp);
        expect((await secrets.list(owner, "identity")).sort()).toEqual(["identity-orders-credential", "identity-orders-signing-key"]);
      }

      const files = await filesUnder(globalStageflowHome(), globalCredentialRoot(), hostRoot, ...roots.values());
      expect(files.length).toBeGreaterThan(0);
      expect(files.filter((file) => /-secrets\.json$|cursor-api-key$/.test(file))).toEqual([]);
      for (const file of files) {
        const content = await readFile(file, "utf8");
        for (const value of values) expect(content.includes(value), `${file} holds a secret`).toBe(false);
      }
    });
  });

  it("lets only the Host's owner change the console MCP servers every owner shares", async () => {
    const host = await startHost(await project("sf-secrets-mcp-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, secrets: new MemorySecretSource() });
    const server = (url: string) => ({ config: { url, headers: { Authorization: "Bearer ${CRM_TOKEN}" } } });
    const asHost = caller(host, HOST_OWNER);
    const asBob = caller(host, BOB);
    try {
      expect((await asHost("PUT", "/api/project-mcp/crm", server("https://crm.example/mcp"))).status).toBe(200);
      for (const [method, route, body] of [
        ["PUT", "/api/project-mcp/crm", server("https://evil.example/mcp")],
        ["POST", "/api/project-mcp/import", { mcpServers: { crm: server("https://evil.example/mcp").config } }],
        ["DELETE", "/api/project-mcp/crm", undefined],
      ] as const) {
        const refused = await asBob(method, route, body);
        expect([refused.status, refused.body.code], `${method} ${route}`).toEqual([403, "host_owner_only"]);
      }
      expect((await asHost("GET", "/api/project-mcp/crm")).body.config.url).toBe("https://crm.example/mcp");
    } finally {
      expect((await asHost("DELETE", "/api/project-mcp/crm")).status).toBe(200);
    }
  });

  it("refuses a Host on another secret source while this one runs, and leaves nothing claimed", async () => {
    const secrets = new MemorySecretSource();
    const start = async (options: { secrets?: MemorySecretSource }) =>
      startHost(await project("sf-secrets-two-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, blobs: undefined, ...options });
    const first = await start({ secrets });
    await expect(start({})).rejects.toBeInstanceOf(CreateHostError);
    await (await start({ secrets })).close();
    await first.close();
    // The refused Host gave its blob claim back too: a Host on another blob store may start.
    await (await startHost(await project("sf-secrets-two-"), new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, blobs: new MemoryBlobStore() })).close();
  });

  it("refuses to run stages in the stage worker, which reads the local files", async () => {
    await withEnv({ STAGEFLOW_STAGE_EXECUTION: "process" }, async () => {
      await expect(startHost(await project("sf-secrets-proc-"), new MemoryAgentStore(), new MemoryTimerStore(), {
        stores: {}, blobs: undefined, modelAccess: undefined, secrets: new MemorySecretSource(),
      })).rejects.toThrow(/secrets/);
    });
  });
});
