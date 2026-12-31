import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { attachmentReferencesSchema } from "./attachments.js";
import { requestOwnerOrLocal } from "../config/fileHostConfigStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  SEND_RETENTION_MS,
  SendLedgerStoreError,
  type SendKey,
  type SendLedgerScope,
  type SendLedgerStore,
  type SendOutcome,
  type SendRecord,
  reserveSend,
} from "../sends/sendLedgerStore.js";
import { sendLedgerStore } from "../sends/storeSelection.js";
import type { EmailAccount } from "./accounts.js";
import { EmailError, type SendEmailInput, type SendEmailResult, type EmailErrorCode } from "./port.js";

const address = z.object({ address: z.email(), name: z.string().max(200).regex(/^[^\r\n]*$/).optional() }).strict();
export const messageIdSchema = z.string().max(998).regex(/^[\x21-\x7e]+$/).regex(/^<[^<>\s@]+@[^<>\s@]+>$/);
const sendSchema = z.object({
  accountId: z.string().min(1), operationKey: z.string().min(1).max(200),
  from: z.email().optional(), to: z.array(address).max(100), cc: z.array(address).max(100).default([]),
  bcc: z.array(address).max(100).default([]), subject: z.string().max(998).regex(/^[^\r\n]*$/),
  text: z.string().max(262144), html: z.string().max(262144).optional(),
  inReplyTo: messageIdSchema.optional(), references: z.array(messageIdSchema).max(100).refine(values => values.join(" ").length <= 8192).optional(),
  attachments: attachmentReferencesSchema.optional(),
}).strict().refine(input => input.to.length + input.cc.length + input.bcc.length > 0);

export function validateSend(input: unknown, account: EmailAccount): SendEmailInput {
  const parsed = sendSchema.safeParse(input);
  if (!parsed.success) throw new EmailError("EMAIL_INVALID_INPUT");
  const from = parsed.data.from ?? account.address;
  if (![account.address, ...account.senderAliases].some(value => value.toLowerCase() === from.toLowerCase())) {
    throw new EmailError("EMAIL_UNAUTHORIZED");
  }
  return { ...parsed.data, from };
}

export type SubmissionRecord = {
  operationId: string; accountId: string; operationKey: string; hash: string;
  state: "pending" | "submitted" | "failed" | "unknown"; createdAt: string;
  receipt?: SendEmailResult; error?: { code: EmailErrorCode; retryable: boolean };
};

type Submit = (operationId: string, accepted: (receipt: SendEmailResult) => Promise<void>) => Promise<SendEmailResult>;

/**
 * Durable record of email submissions, so a retried tool call or a resumed stage never sends twice. The message goes
 * out only after the record is reserved in the store, and a record found still pending that this ledger is not sending
 * is an uncertain outcome, never a resend.
 */
export class EmailSubmissions {
  private readonly of: SendLedgerScope;
  private readonly store: SendLedgerStore;
  private readonly writer = randomUUID();
  /** Submissions in flight, by account, operation key and content. */
  private readonly active = new Map<string, Promise<SendEmailResult>>();
  private accepting = true;

  constructor(scope: string, private readonly owner: OwnerScope = requestOwnerOrLocal()) {
    this.of = { kind: "email", scope };
    this.store = sendLedgerStore(owner, this.of);
  }

  async list(): Promise<SubmissionRecord[]> {
    let records: SendRecord[];
    try {
      records = await this.store.list(this.owner, this.of);
    } catch {
      throw new EmailError("EMAIL_STORAGE_FAILED", true);
    }
    return records.map((record) => this.view(record));
  }
  async drain(): Promise<void> { await Promise.allSettled(this.active.values()); }
  setAccepting(accepting: boolean): void { this.accepting = accepting; }

  async send(input: SendEmailInput, submit: Submit, identity?: unknown): Promise<SendEmailResult> {
    if (!this.accepting) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
    const hash = createHash("sha256").update(JSON.stringify(identity === undefined ? input : { input, identity })).digest("hex");
    const flight = flightKey(input.accountId, input.operationKey, hash);
    let work = this.active.get(flight);
    if (!work) {
      work = this.perform(input, hash, submit).finally(() => { this.active.delete(flight); });
      this.active.set(flight, work);
    }
    return work;
  }

  private async perform(input: SendEmailInput, hash: string, submit: Submit): Promise<SendEmailResult> {
    const key: SendKey = { ...this.of, accountId: input.accountId, operationKey: input.operationKey };
    const operationId = randomUUID();
    const createdAt = new Date().toISOString();
    let reservation;
    try {
      reservation = await reserveSend(this.store, this.owner, key, { operationId, hash, reservedBy: this.writer, createdAt });
    } catch (error) {
      if (error instanceof SendLedgerStoreError && error.code === "SEND_LEDGER_FULL") throw new EmailError("EMAIL_RESOURCE_LIMIT");
      throw new EmailError("EMAIL_STORAGE_FAILED", true);
    }
    if (!reservation.reserved) {
      const found = reservation.record;
      if (found.hash !== hash) throw new EmailError("EMAIL_OPERATION_CONFLICT");
      const receipt = readableReceipt(found.receipt as SendEmailResult | undefined);
      if (receipt) return receipt;
      if (found.state === "failed" && found.error) throw new EmailError(found.error.code as EmailErrorCode, found.error.retryable);
      throw new EmailError("EMAIL_SEND_OUTCOME_UNKNOWN");
    }
    try {
      // Completed records expire after 30 days; unresolved records are never evicted.
      await this.store.prune(this.owner, this.of, new Date(Date.parse(createdAt) - SEND_RETENTION_MS).toISOString());
    } catch { /* Old records stay until a later send removes them. */ }

    const settle = (outcome: SendOutcome) => this.store.settle(this.owner, key, operationId, structuredClone(outcome));
    let checkpoint: SendEmailResult | undefined;
    try {
      const receipt = await submit(operationId, async (accepted) => {
        checkpoint = structuredClone(accepted);
        await settle({ state: "submitted", receipt: checkpoint });
      });
      // After a checkpoint, what is kept when this write fails is the receipt with the copy's outcome.
      if (checkpoint) checkpoint = structuredClone(receipt);
      await settle({ state: "submitted", receipt });
      return structuredClone(receipt);
    } catch (error) {
      if (checkpoint) {
        if (checkpoint.sentCopy?.state === "pending") {
          checkpoint.sentCopy = { state: "unknown", error: "EMAIL_STORAGE_FAILED" };
          checkpoint.warnings = ["EMAIL_SENT_COPY_OUTCOME_UNKNOWN"];
        }
        checkpoint.warnings = [...checkpoint.warnings ?? [], "EMAIL_STORAGE_FAILED"];
        try { await settle({ state: "submitted", receipt: checkpoint }); } catch { /* The stored record still forbids resubmission. */ }
        return structuredClone(checkpoint);
      }
      const fault = error instanceof EmailError ? error : new EmailError("EMAIL_SEND_OUTCOME_UNKNOWN");
      try {
        await settle({
          state: fault.code === "EMAIL_SEND_OUTCOME_UNKNOWN" ? "unknown" : "failed",
          error: { code: fault.code, retryable: fault.retryable },
        });
      } catch {
        // The previously durable pending record is sufficient to forbid resubmission.
        throw new EmailError("EMAIL_SEND_OUTCOME_UNKNOWN");
      }
      throw fault;
    }
  }

  private view(record: SendRecord): SubmissionRecord {
    const sending = this.active.has(flightKey(record.accountId, record.operationKey, record.hash));
    const receipt = record.receipt as SendEmailResult | undefined;
    return {
      operationId: record.operationId, accountId: record.accountId, operationKey: record.operationKey, hash: record.hash,
      state: record.state === "pending" && !sending ? "unknown" : record.state,
      createdAt: record.createdAt,
      ...(receipt ? { receipt: sending ? receipt : readableReceipt(receipt)! } : {}),
      ...(record.error ? { error: record.error as SubmissionRecord["error"] } : {}),
    };
  }
}

/** A sent copy still pending in a record nobody here is filing was left by a writer that stopped. */
function readableReceipt(receipt: SendEmailResult | undefined): SendEmailResult | undefined {
  if (!receipt) return undefined;
  const copy = structuredClone(receipt);
  if (copy.sentCopy?.state === "pending") {
    copy.sentCopy = { state: "unknown" };
    copy.warnings = ["EMAIL_SENT_COPY_OUTCOME_UNKNOWN"];
  }
  return copy;
}

function flightKey(accountId: string, operationKey: string, hash: string): string {
  return JSON.stringify([accountId, operationKey, hash]);
}
