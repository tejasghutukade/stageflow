import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineMailboxStoreConformance, defineSendLedgerStoreConformance } from "../src/conformance/index.js";
import { createFileMailboxStore } from "../src/email/fileMailboxStore.js";
import { MemoryMailboxStore } from "../src/email/memoryMailboxStore.js";
import { ownerScope } from "../src/owner/ownerScope.js";
import { createFileSendLedgerStore } from "../src/sends/fileSendLedgerStore.js";
import { MemorySendLedgerStore } from "../src/sends/memorySendLedgerStore.js";

const owner = ownerScope("alice");
const otherOwner = ownerScope("bob");

const memory = <S>(store: S) => ({ store, owner, otherOwner, scope: "/projects/one", otherScope: "/projects/two" });

async function files<S>(make: () => S) {
  const root = await mkdtemp(path.join(tmpdir(), "sf-send-store-"));
  return {
    store: make(),
    owner,
    otherOwner,
    scope: path.join(root, "one"),
    otherScope: path.join(root, "two"),
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

defineSendLedgerStoreConformance("MemorySendLedgerStore", () => memory(new MemorySendLedgerStore()));
defineSendLedgerStoreConformance("file", () => files(() => createFileSendLedgerStore({ owner })));
defineMailboxStoreConformance("MemoryMailboxStore", () => memory(new MemoryMailboxStore()));
defineMailboxStoreConformance("file", () => files(() => createFileMailboxStore({ owner })));
