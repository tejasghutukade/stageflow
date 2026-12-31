import { randomUUID } from "node:crypto";
import { requestOwnerOrLocal } from "../config/fileHostConfigStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  SEND_RETENTION_MS,
  SendLedgerStoreError,
  type SendKey,
  type SendLedgerScope,
  type SendLedgerStore,
  type SendRecord,
  reserveSend,
} from "../sends/sendLedgerStore.js";
import { sendLedgerStore } from "../sends/storeSelection.js";
import { ChannelError, type ChannelErrorCode } from "./errors.js";
import type { SendReceipt } from "./types.js";

export type ChannelSendRecord = {
  operationId: string;
  connectionId: string;
  operationKey: string;
  hash: string;
  state: "pending" | "submitted" | "failed" | "unknown";
  createdAt: string;
  receipt?: SendReceipt;
  error?: { code: ChannelErrorCode; retryable: boolean };
};

export type ChannelSendIdentity = { connectionId: string; operationKey: string; hash: string };

/**
 * Durable record of send attempts, so a retried tool call or a resumed stage never sends twice. It stores a hash of
 * the request, never the message text. The message goes out only after the record is reserved in the store, and a
 * record found still pending that this ledger is not sending is an uncertain outcome, never a resend.
 */
export class ChannelSends {
  private readonly of: SendLedgerScope;
  private readonly store: SendLedgerStore;
  private readonly owner: OwnerScope;
  private readonly writer = randomUUID();
  /** Sends in flight, by connection, operation key and content. */
  private readonly active = new Map<string, Promise<SendReceipt>>();
  private accepting = true;

  constructor(scope: string, owner: OwnerScope = requestOwnerOrLocal()) {
    this.owner = owner;
    this.of = { kind: "channel", scope };
    this.store = sendLedgerStore(owner, this.of);
  }

  async list(): Promise<ChannelSendRecord[]> {
    const records = await this.store.list(this.owner, this.of);
    return records.map((record) => this.view(record));
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.active.values());
  }

  setAccepting(accepting: boolean): void {
    this.accepting = accepting;
  }

  async send(identity: ChannelSendIdentity, submit: () => Promise<SendReceipt>): Promise<SendReceipt> {
    if (!this.accepting) throw new ChannelError("CHANNEL_CONNECTION_FAILED", true, { connectionId: identity.connectionId });
    const flight = flightKey(identity.connectionId, identity.operationKey, identity.hash);
    let work = this.active.get(flight);
    if (!work) {
      work = this.perform(identity, submit).finally(() => { this.active.delete(flight); });
      this.active.set(flight, work);
    }
    return work;
  }

  private async perform(identity: ChannelSendIdentity, submit: () => Promise<SendReceipt>): Promise<SendReceipt> {
    const { connectionId } = identity;
    const failure = (code: ChannelErrorCode, retryable = false) => new ChannelError(code, retryable, { connectionId });
    const key: SendKey = { ...this.of, accountId: connectionId, operationKey: identity.operationKey };
    const operationId = randomUUID();
    const createdAt = new Date().toISOString();
    let reservation;
    try {
      reservation = await reserveSend(this.store, this.owner, key, { operationId, hash: identity.hash, reservedBy: this.writer, createdAt });
    } catch (error) {
      if (error instanceof SendLedgerStoreError && error.code === "SEND_LEDGER_FULL") throw failure("CHANNEL_RESOURCE_LIMIT");
      throw failure("CHANNEL_STORAGE_FAILED", true);
    }
    if (!reservation.reserved) {
      const found = reservation.record;
      if (found.hash !== identity.hash) throw failure("CHANNEL_OPERATION_CONFLICT");
      if (found.receipt) return structuredClone(found.receipt as SendReceipt);
      if (found.state === "failed" && found.error) throw failure(found.error.code as ChannelErrorCode, found.error.retryable);
      throw failure("CHANNEL_SEND_OUTCOME_UNKNOWN");
    }
    try {
      await this.store.prune(this.owner, this.of, new Date(Date.parse(createdAt) - SEND_RETENTION_MS).toISOString());
    } catch { /* Old records stay until a later send removes them. */ }

    let receipt: SendReceipt;
    try {
      receipt = await submit();
    } catch (error) {
      const fault = error instanceof ChannelError ? error : failure("CHANNEL_SEND_OUTCOME_UNKNOWN");
      try {
        await this.store.settle(this.owner, key, operationId, {
          state: fault.code === "CHANNEL_SEND_OUTCOME_UNKNOWN" ? "unknown" : "failed",
          error: { code: fault.code, retryable: fault.retryable },
        });
      } catch {
        // The pending record forbids another send.
        throw failure("CHANNEL_SEND_OUTCOME_UNKNOWN");
      }
      throw failure(fault.code, fault.retryable);
    }
    try {
      await this.store.settle(this.owner, key, operationId, { state: "submitted", receipt: structuredClone(receipt) });
    } catch {
      return { ...structuredClone(receipt), warnings: [...(receipt.warnings ?? []), "CHANNEL_STORAGE_FAILED"] };
    }
    return structuredClone(receipt);
  }

  private view(record: SendRecord): ChannelSendRecord {
    const sending = this.active.has(flightKey(record.accountId, record.operationKey, record.hash));
    return {
      operationId: record.operationId,
      connectionId: record.accountId,
      operationKey: record.operationKey,
      hash: record.hash,
      state: record.state === "pending" && !sending ? "unknown" : record.state,
      createdAt: record.createdAt,
      ...(record.receipt ? { receipt: record.receipt as SendReceipt } : {}),
      ...(record.error ? { error: record.error as ChannelSendRecord["error"] } : {}),
    };
  }
}

function flightKey(connectionId: string, operationKey: string, hash: string): string {
  return JSON.stringify([connectionId, operationKey, hash]);
}
