import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INBOUND_EVENT_RETENTION_MS, MemoryInboundEventStore } from "../src/inbound/inboundEventStore.js";
import { ownerScope } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { runRetentionSweep } from "../src/runtime/runRetentionSweep.js";

const HOST = ownerScope("host");
const ALICE = ownerScope("alice");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("the retention sweep and an injected inbound event store", () => {
  it("prunes old inbound events of every owner on any store, and keeps recent ones", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-inbound-retention-"));
    dirs.push(workspace);
    const store = new MemoryRunStore({ workspaceRoot: workspace });
    const root = await mkdtemp(path.join(tmpdir(), "sf-inbound-retention-root-"));
    dirs.push(root);
    await store.ensureProject(ALICE, root);
    const inbound = new MemoryInboundEventStore();
    const now = new Date("2026-12-01T00:00:00.000Z");
    const old = new Date(now.getTime() - INBOUND_EVENT_RETENTION_MS - 60_000).toISOString();
    const recent = new Date(now.getTime() - 60_000).toISOString();
    const claim = (owner: typeof HOST, key: string, receivedAt: string) =>
      inbound.claim(owner, { source: "webhook:t", dedupeKey: key, receivedAt, staleAfterMs: INBOUND_EVENT_RETENTION_MS * 2 });
    for (const owner of [HOST, ALICE]) {
      await claim(owner, "old", old);
      await claim(owner, "recent", recent);
    }
    await runRetentionSweep(store, undefined, { execute: true, now, artifactOwner: HOST, inboundEvents: inbound });
    for (const owner of [HOST, ALICE]) {
      // A pruned event is new again; a kept one is still a duplicate (or in progress).
      expect((await claim(owner, "old", now.toISOString())).status).toBe("fresh");
      expect((await claim(owner, "recent", now.toISOString())).status).not.toBe("fresh");
    }
  });
});
