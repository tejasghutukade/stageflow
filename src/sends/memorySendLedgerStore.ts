import type { OwnerScope } from "../owner/ownerScope.js";
import {
  MAX_SEND_RECORDS,
  SendLedgerStoreError,
  sendRecordPrunable,
  type SendKey,
  type SendLedgerScope,
  type SendLedgerStore,
  type SendOutcome,
  type SendRecord,
  type SendReservation,
  type SendReservationResult,
} from "./sendLedgerStore.js";

/** Send records in memory, for tests and for an embedding Host that keeps nothing across restarts. */
export class MemorySendLedgerStore implements SendLedgerStore {
  private readonly ledgers = new Map<string, SendRecord[]>();

  async reserve(owner: OwnerScope, key: SendKey, reservation: SendReservation): Promise<SendReservationResult> {
    const records = this.records(owner, key);
    const found = find(records, key);
    if (found) return { reserved: false, record: structuredClone(found) };
    if (records.length >= MAX_SEND_RECORDS) throw new SendLedgerStoreError("SEND_LEDGER_FULL");
    records.push({ ...reservation, accountId: key.accountId, operationKey: key.operationKey, state: "pending" });
    return { reserved: true };
  }

  async settle(owner: OwnerScope, key: SendKey, operationId: string, outcome: SendOutcome): Promise<void> {
    const record = find(this.records(owner, key), key);
    if (record?.operationId !== operationId) throw new SendLedgerStoreError("SEND_LEDGER_STORAGE_FAILED");
    delete record.receipt;
    delete record.error;
    Object.assign(record, structuredClone(outcome));
  }

  async list(owner: OwnerScope, of: SendLedgerScope): Promise<SendRecord[]> {
    return structuredClone(this.records(owner, of));
  }

  async prune(owner: OwnerScope, of: SendLedgerScope, before: string): Promise<void> {
    this.ledgers.set(ledgerKey(owner, of), this.records(owner, of).filter((record) => !sendRecordPrunable(record, before)));
  }

  private records(owner: OwnerScope, of: SendLedgerScope): SendRecord[] {
    const id = ledgerKey(owner, of);
    let records = this.ledgers.get(id);
    if (!records) this.ledgers.set(id, (records = []));
    return records;
  }
}

function ledgerKey(owner: OwnerScope, of: SendLedgerScope): string {
  return JSON.stringify([owner.id, of.kind, of.scope]);
}

function find(records: SendRecord[], key: SendKey): SendRecord | undefined {
  return records.find((record) => record.accountId === key.accountId && record.operationKey === key.operationKey);
}
