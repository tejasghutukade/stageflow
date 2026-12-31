import type { OwnerScope } from "../owner/ownerScope.js";

export type SendKind = "channel" | "email";

/** The records of one project root's sends of one kind. */
export type SendLedgerScope = { kind: SendKind; scope: string };

/** One send. `accountId` is the email account id, or the channel connection id. */
export type SendKey = SendLedgerScope & { accountId: string; operationKey: string };

export type SendError = { code: string; retryable: boolean };

/** A send attempt. It holds a hash of the message and the provider's receipt, never the message text. */
export type SendRecord = {
  operationId: string;
  accountId: string;
  operationKey: string;
  hash: string;
  state: "pending" | "submitted" | "failed" | "unknown";
  /** When it was reserved. */
  createdAt: string;
  /** Who reserved it: one writer's id. The local files do not keep it. */
  reservedBy?: string;
  receipt?: object;
  error?: SendError;
};

export type SendReservation = { operationId: string; hash: string; reservedBy: string; createdAt: string };
export type SendReservationResult = { reserved: true } | { reserved: false; record: SendRecord };
export type SendOutcome = { state: "submitted" | "failed" | "unknown"; receipt?: object; error?: SendError };

export type SendLedgerStoreErrorCode = "SEND_LEDGER_FULL" | "SEND_LEDGER_STORAGE_FAILED";

/** The only error a store needs to throw. The message is the code: a driver's text could name a URL or a value. */
export class SendLedgerStoreError extends Error {
  constructor(readonly code: SendLedgerStoreErrorCode) {
    super(code);
    this.name = "SendLedgerStoreError";
  }
}

/** Finished records are kept this long. */
export const SEND_RETENTION_MS = 30 * 86400000;
/** How many records the built-in stores keep for one owner, kind and scope. */
export const MAX_SEND_RECORDS = 10000;

/**
 * Whether `prune(before)` may remove the record: it was reserved before `before` and it is finished. A pending or
 * unknown send, or one whose sent copy is, is unresolved and is never removed.
 */
export function sendRecordPrunable(
  record: { state: string; createdAt: string; receipt?: object },
  before: string,
): boolean {
  if (record.state !== "submitted" && record.state !== "failed") return false;
  const copy = (record.receipt as { sentCopy?: { state?: string } } | undefined)?.sentCopy?.state;
  if (copy === "pending" || copy === "unknown") return false;
  return Date.parse(record.createdAt) < Date.parse(before);
}

/**
 * What the Host has sent, so a resumed stage or a retried tool call never sends twice. A message goes out only after
 * `reserve` has resolved with `reserved: true`.
 */
export interface SendLedgerStore {
  /**
   * Inserts a pending record for `key`, or answers the one it has, however old. One atomic step: of callers with the
   * same key, one gets `reserved: true`. May throw `SEND_LEDGER_FULL` for a new key.
   */
  reserve(owner: OwnerScope, key: SendKey, reservation: SendReservation): Promise<SendReservationResult>;
  /**
   * Replaces the state, receipt and error of the record `operationId` reserved. An email with a sent copy is settled
   * twice. Throws when there is no such record.
   */
  settle(owner: OwnerScope, key: SendKey, operationId: string, outcome: SendOutcome): Promise<void>;
  list(owner: OwnerScope, of: SendLedgerScope): Promise<SendRecord[]>;
  /** Removes the records `sendRecordPrunable(record, before)` allows. */
  prune(owner: OwnerScope, of: SendLedgerScope, before: string): Promise<void>;
}

/**
 * `reserve`, asked once more after `prune` when the store is full: a store may count its expired records and leave
 * removing them to `prune`. A full store has no record for this key, so the prune cannot let it be sent again.
 */
export async function reserveSend(
  store: SendLedgerStore,
  owner: OwnerScope,
  key: SendKey,
  reservation: SendReservation,
): Promise<SendReservationResult> {
  try {
    return await store.reserve(owner, key, reservation);
  } catch (error) {
    if (!(error instanceof SendLedgerStoreError && error.code === "SEND_LEDGER_FULL")) throw error;
    const cutoff = new Date(Date.parse(reservation.createdAt) - SEND_RETENTION_MS).toISOString();
    try {
      await store.prune(owner, { kind: key.kind, scope: key.scope }, cutoff);
    } catch {
      throw error;
    }
    return store.reserve(owner, key, reservation);
  }
}
