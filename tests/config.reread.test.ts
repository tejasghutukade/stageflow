import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerA2aEndpoints } from "../src/a2a/ownerEndpoints.js";
import { OwnerCommunications } from "../src/agents/communications/ownerCommunications.js";
import { createChannelHost } from "../src/channels/host.js";
import { registerChannelProvider, unregisterChannelProvider } from "../src/channels/providers.js";
import { startChannelService } from "../src/channels/service.js";
import { claimHostConfigStore } from "../src/config/hostConfigSelection.js";
import { HostConfigStoreError } from "../src/config/hostConfigStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import { EmailAccounts } from "../src/email/accounts.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { fakeChannelProvider } from "./fixtures/fakeChannelProvider.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-reread-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function claim(store: MemoryHostConfigStore): void {
  cleanups.push(claimHostConfigStore(store));
}

const connections = (...ids: string[]) =>
  `version: 1\nconnections:\n${ids.map((id) => `  - id: ${id}\n    provider: fake\n    config: { inbox: a@b.test }\n    secrets: { token: env:FAKE_TOKEN }\n`).join("")}`;

describe("a channel service whose configuration could not be read", () => {
  it("reads it once again for callers that arrive together, and checks each connection once", async () => {
    let checks = 0;
    const provider = fakeChannelProvider();
    registerChannelProvider({ ...provider, check: async (...args) => { checks += 1; return provider.check(...args); } });
    cleanups.push(() => unregisterChannelProvider(provider.id));
    const store = new MemoryHostConfigStore();
    await store.put(LOCAL_OWNER, "connections", connections("box"), { expected: undefined });
    let reads = 0;
    const get = store.get.bind(store);
    store.get = async (owner, key) => {
      reads += 1;
      if (reads === 1) throw new HostConfigStoreError("HOST_CONFIG_STORAGE_FAILED");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return get(owner, key);
    };
    claim(store);
    process.env.FAKE_TOKEN = "t";
    cleanups.push(() => { delete process.env.FAKE_TOKEN; });
    const service = startChannelService(await scratch(), { owner: LOCAL_OWNER, intervalMs: 3_600_000 });
    cleanups.push(() => service.stop());
    const listed = await Promise.all([service.list(), service.list(), service.list()]);
    expect(listed.map((entry) => entry.connections.length)).toEqual([1, 1, 1]);
    expect(reads).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(checks).toBe(1);
  });

  it("keeps the newer connections when an older read finishes last", async () => {
    const store = new MemoryHostConfigStore();
    registerChannelProvider(fakeChannelProvider());
    cleanups.push(() => unregisterChannelProvider(fakeChannelProvider().id));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const answers = [connections("first"), connections("older"), connections("newer")];
    let reads = 0;
    store.get = async () => {
      const text = answers[reads];
      reads += 1;
      if (reads === 2) await held;
      return text;
    };
    claim(store);
    const host = await createChannelHost(await scratch(), { owner: LOCAL_OWNER }).open();
    const older = host.reload();
    await host.reload();
    release();
    await older;
    expect(host.registry.list().map((entry) => entry.id)).toEqual(["newer"]);
  });
});

describe("email health", () => {
  const connection = { host: "mail.example.com", port: 993, username: "a@example.com", auth: { type: "password", secretRef: "env:MAIL" } };
  const account = { displayName: "Inbox", address: "a@example.com", imap: connection, smtp: connection };
  const health = (accountId: string, checkedAt: string) => ({ accountId, checkedAt, capabilities: { operations: [], searchFields: [], idle: false } });

  it("is not replaced by an older check, or saved for settings that were not the ones checked", async () => {
    claim(new MemoryHostConfigStore());
    const root = await scratch();
    const accounts = await new EmailAccounts(root).open();
    const created = await accounts.create(account);
    await accounts.recordHealth(health(created.accountId, "2026-01-02T00:00:00Z"));
    await accounts.recordHealth(health(created.accountId, "2026-01-01T00:00:00Z"));
    expect(accounts.health(created.accountId)?.checkedAt).toBe("2026-01-02T00:00:00Z");

    // Another writer changes the account between the check and the save.
    const other = await new EmailAccounts(root).open();
    await other.update(created.accountId, { displayName: "Changed" });
    await expect(accounts.recordHealth(health(created.accountId, "2026-01-03T00:00:00Z"), created)).rejects.toMatchObject({ code: "EMAIL_CONNECTION_FAILED" });
    expect((await new EmailAccounts(root).open()).health(created.accountId)).toBeUndefined();
  });
});

describe("a stage worker and a connections file that does not load", () => {
  it("is not started, with or without channels on the stage, so no env: value reaches it", async () => {
    const root = await scratch();
    await writeFile(path.join(root, "connections.yaml"), "version: [");
    const fork = vi.fn(() => { throw new Error("forked"); });
    const launcher = new StageProcessLauncher({ forkFn: fork as never });
    expect(await launcher.launch({ owner: LOCAL_OWNER, runId: "run-broken", stageId: "s", rootDir: root, factoryCwd: root }))
      .toMatchObject({ type: "failed", reason: "CHANNEL_INVALID_INPUT" });
    expect(fork).not.toHaveBeenCalled();
  });
});

describe("what a Host leaves out is said", () => {
  it("answers no contact for a connection that cannot be resolved", async () => {
    const host = { open: async () => host, registry: { resolve: () => Promise.reject(new Error("unreadable")) } };
    const communications = new OwnerCommunications({ channels: () => host, hostOwner: LOCAL_OWNER } as never);
    await expect(communications.contact(LOCAL_OWNER, "box")).resolves.toBeUndefined();
  });

  it("logs an owner whose A2A configuration could not be read at start", async () => {
    const store = new MemoryHostConfigStore();
    store.get = async () => { throw new HostConfigStoreError("HOST_CONFIG_STORAGE_FAILED"); };
    claim(store);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const home = await scratch();
    const endpoints = new OwnerA2aEndpoints({ hostOwner: LOCAL_OWNER, homeDir: home, rootDir: home, owners: async () => [ownerScope("alice")] } as never);
    await endpoints.start();
    expect(logged.mock.calls.join(" ")).toContain("HOST_CONFIG_STORAGE_FAILED");
  });
});
