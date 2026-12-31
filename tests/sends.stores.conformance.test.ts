import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defineMailboxStoreConformance, defineSendLedgerStoreConformance } from "../src/conformance/index.js";
import { createFileMailboxStore } from "../src/email/fileMailboxStore.js";
import { MemoryMailboxStore } from "../src/email/memoryMailboxStore.js";
import { ownerScope } from "../src/owner/ownerScope.js";
import { ownerSecretsDirName } from "../src/secrets/fileSecretSource.js";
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

describe("file send and mailbox stores on disk", () => {
  it("writes another owner's files under .stageflow/owners/<digest>", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-send-store-"));
    try {
      const sends = createFileSendLedgerStore({ owner });
      for (const kind of ["channel", "email"] as const) {
        await sends.reserve(
          otherOwner,
          { kind, scope: root, accountId: "acct", operationKey: "k" },
          { operationId: "op", hash: "h", reservedBy: "w", createdAt: "2026-06-01T00:00:00.000Z" },
        );
      }
      await createFileMailboxStore({ owner }).put(otherOwner, root, "{}", { expected: undefined });
      const owned = path.join(root, ".stageflow", "owners", ownerSecretsDirName(otherOwner));
      for (const file of ["channel-sends.json", "email-submissions.json", "email-events.json"]) {
        await expect(readFile(path.join(owned, file), "utf8")).resolves.toBeTruthy();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
