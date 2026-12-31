import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { storeRootFor } from "../runstore/paths.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import {
  MAX_SEND_RECORDS,
  SEND_RETENTION_MS,
  SendLedgerStoreError,
  sendRecordPrunable,
  type SendKey,
  type SendKind,
  type SendLedgerScope,
  type SendLedgerStore,
  type SendOutcome,
  type SendRecord,
  type SendReservation,
  type SendReservationResult,
} from "./sendLedgerStore.js";

const FILES: Record<SendKind, string> = { channel: "channel-sends.json", email: "email-submissions.json" };

/** A record as its file holds it: a channel send names its account `connectionId`. */
type Saved = Omit<SendRecord, "accountId" | "reservedBy"> & { accountId?: string; connectionId?: string };
type Ledger = { file: string; records: Saved[]; reservedBy: Map<string, string> };

/**
 * The local files: `.stageflow/channel-sends.json` and `.stageflow/email-submissions.json` in the scope. `owner`'s
 * records are those files; another owner's are under `.stageflow/owners/<digest>/`. Each file is read once and then
 * written by this store alone, so use one store for a file at a time. A record read as pending was left by a writer
 * that stopped: it is `unknown`.
 */
export class FileSendLedgerStore implements SendLedgerStore {
  private readonly ledgers = new Map<string, Ledger>();

  constructor(private readonly options: { owner: OwnerScope }) {}

  /** Reads the file now, so a file that does not parse fails here and not at the first send. */
  load(owner: OwnerScope, of: SendLedgerScope): void {
    this.ledger(owner, of);
  }

  async reserve(owner: OwnerScope, key: SendKey, reservation: SendReservation): Promise<SendReservationResult> {
    const ledger = this.ledger(owner, key);
    const found = find(ledger, key);
    if (found) return { reserved: false, record: read(ledger, found) };
    const cutoff = new Date(Date.parse(reservation.createdAt) - SEND_RETENTION_MS).toISOString();
    ledger.records = ledger.records.filter((record) => !sendRecordPrunable(record, cutoff));
    if (ledger.records.length >= MAX_SEND_RECORDS) throw new SendLedgerStoreError("SEND_LEDGER_FULL");
    const record: Saved = {
      operationId: reservation.operationId,
      ...(key.kind === "channel" ? { connectionId: key.accountId } : { accountId: key.accountId }),
      operationKey: key.operationKey,
      hash: reservation.hash,
      state: "pending",
      createdAt: reservation.createdAt,
    };
    ledger.records.push(record);
    try {
      this.persist(ledger);
    } catch (error) {
      ledger.records = ledger.records.filter((other) => other !== record);
      throw error;
    }
    ledger.reservedBy.set(record.operationId, reservation.reservedBy);
    return { reserved: true };
  }

  async settle(owner: OwnerScope, key: SendKey, operationId: string, outcome: SendOutcome): Promise<void> {
    const ledger = this.ledger(owner, key);
    const record = find(ledger, key);
    if (record?.operationId !== operationId) throw new SendLedgerStoreError("SEND_LEDGER_STORAGE_FAILED");
    record.state = outcome.state;
    if (outcome.receipt) record.receipt = structuredClone(outcome.receipt);
    else delete record.receipt;
    if (outcome.error) record.error = { ...outcome.error };
    else delete record.error;
    try {
      this.persist(ledger);
    } catch (error) {
      // The file still says pending, which forbids another send; say no more than that here.
      if (record.state === "failed") record.state = "unknown";
      throw error;
    }
  }

  async list(owner: OwnerScope, of: SendLedgerScope): Promise<SendRecord[]> {
    const ledger = this.ledger(owner, of);
    return ledger.records.map((record) => read(ledger, record));
  }

  async prune(owner: OwnerScope, of: SendLedgerScope, before: string): Promise<void> {
    const ledger = this.ledger(owner, of);
    const kept = ledger.records.filter((record) => !sendRecordPrunable(record, before));
    if (kept.length === ledger.records.length) return;
    ledger.records = kept;
    this.persist(ledger);
  }

  private persist(ledger: Ledger): void {
    mkdirSync(path.dirname(ledger.file), { recursive: true, mode: 0o700 });
    const temporary = `${ledger.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(ledger.records), { mode: 0o600 });
    renameSync(temporary, ledger.file);
  }

  private ledger(owner: OwnerScope, of: SendLedgerScope): Ledger {
    const root = storeRootFor(of.scope);
    const file = path.join(sameOwner(owner, this.options.owner) ? root : path.join(root, "owners", ownerSecretsDirName(owner)), FILES[of.kind]);
    let ledger = this.ledgers.get(file);
    if (!ledger) {
      const records: Saved[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
      for (const record of records) {
        if (record.state === "pending") record.state = "unknown";
        const receipt = record.receipt as { sentCopy?: { state: string }; warnings?: string[] } | undefined;
        if (receipt?.sentCopy?.state === "pending") {
          receipt.sentCopy = { state: "unknown" };
          receipt.warnings = ["EMAIL_SENT_COPY_OUTCOME_UNKNOWN"];
        }
      }
      this.ledgers.set(file, (ledger = { file, records, reservedBy: new Map() }));
    }
    return ledger;
  }
}

export function createFileSendLedgerStore(options: { owner: OwnerScope }): FileSendLedgerStore {
  return new FileSendLedgerStore(options);
}

function find(ledger: Ledger, key: SendKey): Saved | undefined {
  return ledger.records.find(
    (record) => (record.connectionId ?? record.accountId) === key.accountId && record.operationKey === key.operationKey,
  );
}

function read(ledger: Ledger, record: Saved): SendRecord {
  const { connectionId, accountId, ...rest } = structuredClone(record);
  const reservedBy = ledger.reservedBy.get(record.operationId);
  return { ...rest, accountId: (connectionId ?? accountId)!, ...(reservedBy !== undefined ? { reservedBy } : {}) };
}
