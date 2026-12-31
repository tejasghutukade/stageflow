import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChannelSends } from "../src/channels/ledger.js";
import { EmailSubmissions } from "../src/email/submissions.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemorySendLedgerStore } from "../src/sends/memorySendLedgerStore.js";
import { MAX_SEND_RECORDS, type SendLedgerStore } from "../src/sends/sendLedgerStore.js";
import { claimSendStores } from "../src/sends/storeSelection.js";

const SCOPE_PREFIX = path.join(tmpdir(), "sf-injected-sends-");
const identity = { connectionId: "c", operationKey: "k", hash: "h" };
const receipt = { providerMessageId: "m1", submittedAt: "2026-01-01T00:00:00.000Z" };
const email = { accountId: "a", operationKey: "k", to: [{ address: "x@example.com" }], subject: "s", text: "t" };
const emailReceipt = async (operationId: string) => ({ operationId, accepted: ["x@example.com"], rejected: [], submittedAt: receipt.submittedAt });

let scope: string;
let release: () => void = () => {};

beforeEach(async () => { scope = await mkdtemp(SCOPE_PREFIX); });
afterEach(async () => {
  release();
  await rm(scope, { recursive: true, force: true });
});

/** A memory store with some calls replaced, claimed as this process's send store. */
function inject(patch: Partial<SendLedgerStore> = {}): SendLedgerStore {
  const memory = new MemorySendLedgerStore();
  const store: SendLedgerStore = {
    reserve: (...args) => memory.reserve(...args),
    settle: (...args) => memory.settle(...args),
    list: (...args) => memory.list(...args),
    prune: (...args) => memory.prune(...args),
    ...patch,
  };
  release = claimSendStores({ sends: store });
  return memory;
}

const fails = async () => { throw new Error("driver error naming postgres://secret@db"); };

describe("send ledgers on an injected store", () => {
  it("send nothing when the reservation fails, and say only a code", async () => {
    inject({ reserve: fails });
    let calls = 0;
    await expect(new ChannelSends(scope).send(identity, async () => { calls++; return receipt; }))
      .rejects.toMatchObject({ code: "CHANNEL_STORAGE_FAILED", message: "CHANNEL_STORAGE_FAILED" });
    await expect(new EmailSubmissions(scope).send(email, async (id) => { calls++; return emailReceipt(id); }))
      .rejects.toMatchObject({ code: "EMAIL_STORAGE_FAILED", message: "EMAIL_STORAGE_FAILED" });
    expect(calls).toBe(0);
  });

  it("write no file", async () => {
    inject();
    await new ChannelSends(scope).send(identity, async () => receipt);
    await new EmailSubmissions(scope).send(email, emailReceipt);
    expect(await readdir(scope)).toEqual([]);
  });

  it("never resend what could not be settled", async () => {
    inject({ settle: fails });
    let calls = 0;
    const submit = async () => { calls++; return receipt; };
    const sends = new ChannelSends(scope);
    expect((await sends.send(identity, submit)).warnings).toEqual(["CHANNEL_STORAGE_FAILED"]);
    await expect(sends.send(identity, submit)).rejects.toMatchObject({ code: "CHANNEL_SEND_OUTCOME_UNKNOWN" });
    expect((await sends.list())[0]!.state).toBe("unknown");
    expect(calls).toBe(1);
  });

  it("send once for four ledgers asking at once, and read the others' pending record as unknown", async () => {
    const memory = inject();
    let calls = 0;
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const submit = async () => { calls++; await held; return receipt; };
    const ledgers = [1, 2, 3, 4].map(() => new ChannelSends(scope));
    const answers = ledgers.map((ledger) => ledger.send(identity, submit).then(() => "sent", (error: { code: string }) => error.code));
    const others = await Promise.all(answers.slice(1));
    expect(others).toEqual(Array(3).fill("CHANNEL_SEND_OUTCOME_UNKNOWN"));
    expect((await ledgers[0]!.list())[0]!.state).toBe("pending");
    expect((await ledgers[1]!.list())[0]!.state).toBe("unknown");
    finish();
    expect(await answers[0]).toBe("sent");
    expect(calls).toBe(1);
    const [record] = await memory.list(LOCAL_OWNER, { kind: "channel", scope });
    expect(record).toMatchObject({ state: "submitted", reservedBy: expect.any(String), createdAt: expect.any(String) });
  });

  it("send again after a store full of expired records refused a new key", async () => {
    const memory = inject();
    for (const kind of ["channel", "email"] as const) {
      const of = { kind, scope };
      for (let i = 0; i < MAX_SEND_RECORDS; i++) {
        const key = { ...of, accountId: "old", operationKey: `${i}` };
        await memory.reserve(LOCAL_OWNER, key, { operationId: `${i}`, hash: "h", reservedBy: "w", createdAt: "2020-01-01T00:00:00.000Z" });
        await memory.settle(LOCAL_OWNER, key, `${i}`, { state: "submitted" });
      }
    }
    await expect(new ChannelSends(scope).send(identity, async () => receipt)).resolves.toEqual(receipt);
    await expect(new EmailSubmissions(scope).send(email, emailReceipt)).resolves.toMatchObject({ accepted: ["x@example.com"] });
  }, 60000);

  it("read a sent copy another writer left pending as unknown", async () => {
    const memory = inject();
    let filing = () => {};
    const held = new Promise<void>((resolve) => { filing = resolve; });
    let checkpointed = () => {};
    const atCheckpoint = new Promise<void>((resolve) => { checkpointed = resolve; });
    const first = new EmailSubmissions(scope).send(email, async (id, accepted) => {
      const sent = { ...await emailReceipt(id), sentCopy: { state: "pending" as const } };
      await accepted(sent);
      checkpointed();
      await held;
      return { ...sent, sentCopy: { state: "completed" as const } };
    });
    await atCheckpoint;
    const again = await new EmailSubmissions(scope).send(email, async () => { throw new Error("must not submit"); });
    expect(again).toMatchObject({ sentCopy: { state: "unknown" }, warnings: ["EMAIL_SENT_COPY_OUTCOME_UNKNOWN"] });
    await memory.prune(LOCAL_OWNER, { kind: "email", scope }, "2100-01-01T00:00:00.000Z");
    expect(await memory.list(LOCAL_OWNER, { kind: "email", scope })).toHaveLength(1);
    filing();
    expect(await first).toMatchObject({ sentCopy: { state: "completed" } });
  });
});
