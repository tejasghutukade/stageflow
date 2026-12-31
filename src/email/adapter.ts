import { Cause, Effect, Exit } from "effect";
import { ImapFlow } from "imapflow";
import { EmailEvents, receivedEventId, type ReceiveMailbox, type ReceiveOutcome } from "./events.js";
import { randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import { EmailSubmissions, validateSend } from "./submissions.js";
import { replyMessage, validateReply } from "./replies.js";
import { attachmentIdentity, prepareAttachments, saveSelectedAttachment } from "./attachments.js";
import { decodeRef, decodeCursor, EMAIL_SOURCE_LIMIT, EMAIL_SEARCH_FIELDS, envelopeSummary, matchesSearch, parseMessage, searchCursor, searchQuery, summarize, type MailRecord, type MailQuery } from "./messages.js";
import { EmailAccounts, resolveEmailSecret, type EmailAccount, type EmailConnection } from "./accounts.js";
import { emailAwait } from "./emailEffect.js";
import {
  EmailError, type EmailMailbox, type EmailEventSource, type EmailAccountStatus,
  type EmailConnectionStatus, type EmailMessageRef, type EmailMessage, type SendEmailInput,
  type SendEmailResult, type ReplyToEmailInput, type SearchEmailsInput, type SearchEmailsResult,
  type EmailReceivedEvent, type EmailMessageSummary,
  type EmailArtifactContext, type PreparedEmailAttachment, type DownloadEmailAttachmentInput, type DownloadEmailAttachmentResult,
} from "./port.js";

const automaticMessageHeaders = { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" };

async function raceDeadline<T>(work: Promise<T>, cancelled: Promise<never>, ms: number, close: () => void): Promise<T> {
  const exit = await Effect.runPromiseExit(
    Effect.raceFirst(
      Effect.raceFirst(
        Effect.tryPromise({ try: () => work, catch: (cause) => cause }),
        Effect.tryPromise({ try: () => cancelled, catch: (cause) => cause }),
      ),
      Effect.sleep(ms).pipe(
        Effect.andThen(Effect.sync(close)),
        Effect.andThen(Effect.fail(new EmailError("EMAIL_TIMEOUT", true))),
      ),
    ),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

function normalizedConnectionError(error: unknown): EmailError {
  if (error instanceof EmailError) return error;
  const fault = error as { code?: string; authenticationFailed?: boolean; responseCode?: number };
  if (fault.authenticationFailed || fault.code === "EAUTH" || fault.responseCode === 535) {
    return new EmailError("EMAIL_AUTH_FAILED");
  }
  if (["ETIMEDOUT", "ETIMEOUT"].includes(fault.code ?? "")) return new EmailError("EMAIL_TIMEOUT", true);
  return new EmailError("EMAIL_CONNECTION_FAILED", true);
}

function connectionStatus(error?: unknown): EmailConnectionStatus {
  if (!error) return { state: "ok" };
  const normalized = normalizedConnectionError(error);
  return { state: "failed", error: { code: normalized.code, retryable: normalized.retryable } };
}

async function receiveOutcome(uid: number, normalize: () => Promise<EmailMessageSummary>): Promise<ReceiveOutcome> {
  try { return { uid, message: await normalize() }; }
  catch (error) {
    if (error instanceof EmailError && (error.code === "EMAIL_INVALID_INPUT" || error.code === "EMAIL_RESOURCE_LIMIT")) return { uid, fault: error.code };
    if (!(error instanceof EmailError)) return { uid, fault: "EMAIL_INVALID_INPUT" };
    throw error;
  }
}

function submittedMime(account: EmailAccount, input: SendEmailInput, operationId: string, attachments: PreparedEmailAttachment[]): Promise<Buffer> {
  return emailAwait(async () => {
  const message = new MailComposer({ from: input.from, to: input.to, cc: input.cc, subject: input.subject,
    text: input.text, html: input.html, inReplyTo: input.inReplyTo, references: input.references,
    attachments, headers: automaticMessageHeaders, messageId: `<${operationId}@stageflow>`, date: new Date(), disableFileAccess: true, disableUrlAccess: true }).compile();
  const stream = message.createReadStream();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > account.sentCopyMaxBytes) { stream.destroy(); throw new EmailError("EMAIL_RESOURCE_LIMIT"); }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
  });
}

/** Both adapters validate account scope before any operation, including unsupported operations. */
export abstract class AccountEmailAdapter implements EmailMailbox, EmailEventSource {
  readonly submissions: EmailSubmissions;
  readonly events: EmailEvents;
  protected readonly cursorKey = randomBytes(32);
  private stopped = false;
  constructor(protected readonly accounts: EmailAccounts) {
    this.submissions = new EmailSubmissions(accounts.scope, accounts.owner);
    this.events = new EmailEvents(accounts, (account, folder, signal) => this.openReceiver(account, folder, signal));
  }
  abstract testAccount(accountId: string, protocol?: "imap" | "smtp" | "both"): Promise<EmailAccountStatus>;
  getReceivedEvent(ref: EmailMessageRef): Promise<EmailReceivedEvent> {
    return emailAwait(async () => {
      await this.accounts.open();
      const account = this.account(ref?.accountId);
      const message = summarize(await this.getMessage(ref));
      if (JSON.stringify(account) !== JSON.stringify(this.account(account.accountId))) throw new EmailError("EMAIL_OPERATION_CONFLICT");
      const identity = decodeRef(account, message.ref);
      const eventId = receivedEventId(this.accounts.scope, account.accountId, identity.mailbox, identity.generation, identity.uid);
      delete message.preview;
      return { type: "email.received", version: 1, eventId, accountId: account.accountId, message,
        receivedAt: message.receivedAt, detectedAt: new Date().toISOString() };
    });
  }
  protected account(accountId: string): EmailAccount {
    if (this.stopped) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
    return this.accounts.get(accountId);
  }

  send(input: SendEmailInput, context?: EmailArtifactContext): Promise<SendEmailResult> {
    return emailAwait(async () => {
      await this.accounts.open();
      const account = this.account(input?.accountId);
      const validated = validateSend(input, account);
      return this.sendValidated(account, validated, context);
    });
  }
  private async sendValidated(account: EmailAccount, validated: SendEmailInput, context?: EmailArtifactContext, identity?: unknown): Promise<SendEmailResult> {
    const attachments = await prepareAttachments(account, validated.attachments, context);
    return this.submissions.send(validated, async (operationId, accepted) => {
      if (JSON.stringify(this.accounts.get(account.accountId)) !== JSON.stringify(account)) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
      const mime = account.sentCopyPolicy === "imap-append" ? await submittedMime(account, validated, operationId, attachments) : undefined;
      if (JSON.stringify(this.account(account.accountId)) !== JSON.stringify(account)) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
      const receipt = await this.submit(account, validated, operationId, attachments, mime);
      if (!mime) return receipt;
      receipt.sentCopy = { state: "pending" };
      await accepted(receipt);
      try {
        if (JSON.stringify(this.account(account.accountId)) !== JSON.stringify(account)) throw new EmailError("EMAIL_CONNECTION_FAILED");
        await this.appendSent(account, mime);
        receipt.sentCopy = { state: "completed" };
      } catch (error) {
        const fault = normalizedConnectionError(error);
        const known = ["EMAIL_INVALID_INPUT", "EMAIL_AUTH_FAILED", "EMAIL_TOKEN_EXPIRED"].includes(fault.code);
        receipt.sentCopy = { state: known ? "failed" : "unknown", error: fault.code };
        receipt.warnings = [known ? "EMAIL_SENT_COPY_FAILED" : "EMAIL_SENT_COPY_OUTCOME_UNKNOWN"];
      }
      return receipt;
    }, attachments.length ? { operation: identity, attachments: attachmentIdentity(attachments) } : identity);
  }
  protected abstract submit(account: EmailAccount, input: SendEmailInput, operationId: string, attachments: PreparedEmailAttachment[], mime?: Buffer): Promise<SendEmailResult>;
  protected abstract appendSent(account: EmailAccount, mime: Buffer): Promise<void>;
  reply(input: ReplyToEmailInput, context?: EmailArtifactContext): Promise<SendEmailResult> {
    return emailAwait(async () => {
      await this.accounts.open();
      const account = this.account(input?.ref?.accountId);
      const validated = validateReply(input);
      const original = await this.getMessage(validated.ref);
      const message = validateSend(replyMessage(account, original, validated), account);
      return this.sendValidated(account, message, context, { operation: "reply", ref: original.ref, replyAll: validated.replyAll });
    });
  }
  downloadAttachment(input: DownloadEmailAttachmentInput, context?: EmailArtifactContext): Promise<DownloadEmailAttachmentResult> {
    return emailAwait(async () => {
      await this.accounts.open();
      const account = this.account(input?.ref?.accountId);
      if (!context) throw new EmailError("EMAIL_UNAUTHORIZED");
      if (!input || Object.keys(input).some(key => !["ref", "attachmentId"].includes(key)) || typeof input.attachmentId !== "string" || !/^(0|[1-9]\d{0,2})$/.test(input.attachmentId)) throw new EmailError("EMAIL_INVALID_INPUT");
      const source = await this.attachmentSource(account, input.ref);
      const validateAccount = (): void => {
        if (JSON.stringify(this.accounts.get(account.accountId)) !== JSON.stringify(account)) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
      };
      validateAccount();
      return saveSelectedAttachment(account, source, input.attachmentId, context, validateAccount);
    });
  }
  protected abstract attachmentSource(account: EmailAccount, ref: EmailMessageRef): Promise<Buffer>;
  abstract getMessage(ref: EmailMessageRef): Promise<EmailMessage>;
  abstract search(input: SearchEmailsInput): Promise<SearchEmailsResult>;
  protected abstract openReceiver(account: EmailAccount, folder: string, signal: () => void): Promise<ReceiveMailbox>;
  start(emit: (event: EmailReceivedEvent) => Promise<void>): Promise<void> {
    return emailAwait(async () => { this.stopped = false; await this.accounts.open(); this.submissions.setAccepting(true); await this.events.start(emit); });
  }
  stop(): Promise<void> {
    return emailAwait(async () => { this.stopped = true; this.submissions.setAccepting(false); await this.events.stop(); await this.submissions.drain(); });
  }

  protected searchPosition(uid: number, high: number, last: number | undefined, query: MailQuery): boolean {
    return uid <= high && (last === undefined || (query.sort === "newest" ? uid < last : uid > last));
  }
  protected status(accountId: string): EmailAccountStatus {
    return {
      accountId, checkedAt: new Date().toISOString(),
      capabilities: { operations: ["testAccount", "send", "reply", "search", "getMessage", "downloadAttachment"], searchFields: [...EMAIL_SEARCH_FIELDS], idle: false },
    };
  }
}

export class InMemoryEmailAdapter extends AccountEmailAdapter {
  private readonly signals = new Map<string, Set<() => void>>();
  private readonly mailboxes = new Map<string, { generation: string; messages: MailRecord[] }>();
  /** Provider fixture data. Content is held only by this test adapter. */
  seedMailbox(accountId: string, messages: MailRecord[], mailbox = "INBOX", generation = "1"): void {
    this.accounts.get(accountId, false);
    this.mailboxes.set(`${accountId}:${mailbox}`, { generation, messages: messages.map(value => ({ ...value, source: Buffer.from(value.source), flags: new Set(value.flags), receivedAt: new Date(value.receivedAt) })) });
    for (const signal of this.signals.get(`${accountId}:${mailbox}`) ?? []) signal();
  }
  protected async openReceiver(account: EmailAccount, folder: string, signal: () => void): Promise<ReceiveMailbox> {
    const key = `${account.accountId}:${folder}`;
    const signals = this.signals.get(key) ?? new Set(); this.signals.set(key, signals); signals.add(signal);
    return {
      snapshot: async () => { const stored = this.mailboxes.get(key); return { generation: stored?.generation ?? "1", high: Math.max(0, ...stored?.messages.map(value => value.uid) ?? []) }; },
      next: async (lower, upper) => {
        let next: number | undefined;
        for (const record of this.mailboxes.get(key)?.messages ?? []) if (record.uid >= lower && record.uid <= upper && (next === undefined || record.uid < next)) next = record.uid;
        return next;
      },
      read: async (lower, upper) => {
        const stored = this.mailboxes.get(key);
        const messages = [];
        for (const record of stored?.messages ?? []) {
          if (record.uid < lower || record.uid > upper) continue;
          const end = record.source.indexOf("\r\n\r\n");
          const headers = record.source.subarray(0, Math.min(end < 0 ? record.source.length : end + 4, 65536));
          messages.push(await receiveOutcome(record.uid, async () => {
            const message = summarize(await parseMessage(account, folder, stored!.generation, { ...record, source: headers }));
            delete message.preview; delete message.hasAttachments;
            return message;
          }));
        }
        return messages;
      },
      close: () => { signals.delete(signal); },
    };
  }
  async search(input: SearchEmailsInput): Promise<SearchEmailsResult> {
    await this.accounts.open();
    const account = this.account(input?.accountId);
    const query = searchQuery(input);
    const { mailbox } = query;
    const stored = this.mailboxes.get(`${account.accountId}:${mailbox}`);
    if (!stored && mailbox !== "INBOX") throw new EmailError("EMAIL_INVALID_INPUT");
    const generation = stored?.generation ?? "1";
    const cursor = decodeCursor(account, query, generation, input.cursor, this.cursorKey);
    const high = cursor?.high ?? Math.max(0, ...stored?.messages.map(value => value.uid) ?? []);
    const records = [...stored?.messages ?? []].sort((a, b) => query.sort === "newest" ? b.uid - a.uid : a.uid - b.uid);
    let inspected = 0;
    const messages = [];
    let last = 0;
    for (const record of records) {
      if (!this.searchPosition(record.uid, high, cursor?.last, query)) continue;
      if (++inspected > account.searchWorkLimit) throw new EmailError("EMAIL_RESOURCE_LIMIT");
      const end = record.source.indexOf("\r\n\r\n");
      const headers = record.source.subarray(0, end < 0 ? Math.min(record.source.length, 65536) : Math.min(end + 4, 65536));
      const summary = summarize(await parseMessage(account, mailbox, generation, { ...record, source: headers }));
      delete summary.hasAttachments; delete summary.preview;
      if (!matchesSearch(summary, query)) continue;
      if (messages.length === query.limit) return { messages, nextCursor: searchCursor(account, query, generation, high, last, this.cursorKey) };
      messages.push(summary);
      last = record.uid;
    }
    return { messages };
  }
  async getMessage(ref: EmailMessageRef): Promise<EmailMessage> {
    await this.accounts.open();
    const account = this.account(ref?.accountId);
    const decoded = decodeRef(account, ref);
    const stored = this.mailboxes.get(`${account.accountId}:${decoded.mailbox}`);
    if (!stored || stored.generation !== decoded.generation) throw new EmailError("EMAIL_STALE_REFERENCE");
    const record = stored.messages.find(value => value.uid === decoded.uid);
    if (!record) throw new EmailError("EMAIL_MESSAGE_NOT_FOUND");
    return parseMessage(account, decoded.mailbox, stored.generation, record);
  }
  readonly sent: SendEmailInput[] = [];
  readonly sentAttachments: PreparedEmailAttachment[][] = [];
  protected async attachmentSource(account: EmailAccount, ref: EmailMessageRef): Promise<Buffer> {
    const decoded = decodeRef(account, ref);
    const stored = this.mailboxes.get(`${account.accountId}:${decoded.mailbox}`);
    if (!stored || stored.generation !== decoded.generation) throw new EmailError("EMAIL_STALE_REFERENCE");
    const record = stored.messages.find(value => value.uid === decoded.uid);
    if (!record) throw new EmailError("EMAIL_MESSAGE_NOT_FOUND");
    if (record.source.length > account.attachmentLimits.downloadBytes) throw new EmailError("EMAIL_RESOURCE_LIMIT");
    return Buffer.from(record.source);
  }
  protected async appendSent(account: EmailAccount, mime: Buffer): Promise<void> {
    const mailbox = this.mailboxes.get(`${account.accountId}:${account.sentFolder}`);
    if (!mailbox) throw new EmailError("EMAIL_INVALID_INPUT");
    mailbox.messages.push({ uid: Math.max(0, ...mailbox.messages.map(value => value.uid)) + 1, source: Buffer.from(mime), flags: new Set(["\\Seen"]), receivedAt: new Date() });
  }
  protected async submit(_account: EmailAccount, input: SendEmailInput, operationId: string, attachments: PreparedEmailAttachment[], _mime?: Buffer): Promise<SendEmailResult> {
    this.sent.push(structuredClone(input));
    this.sentAttachments.push(attachments.map(value => ({ filename: value.filename, content: Buffer.from(value.content) })));
    return { operationId, messageId: `<${operationId}@stageflow>`, accepted: [...input.to, ...input.cc ?? [], ...input.bcc ?? []].map(value => value.address),
      rejected: [], submittedAt: new Date().toISOString() };
  }
  async testAccount(accountId: string, protocol: "imap" | "smtp" | "both" = "both"): Promise<EmailAccountStatus> {
    if (!["imap", "smtp", "both"].includes(protocol)) throw new EmailError("EMAIL_INVALID_INPUT");
    await this.accounts.open();
    this.account(accountId);
    const status = this.status(accountId);
    if (protocol !== "smtp") status.imap = { state: "ok" };
    if (protocol !== "imap") status.smtp = { state: "ok" };
    await this.accounts.recordHealth(status);
    return status;
  }
}

export class LocalEmailAdapter extends AccountEmailAdapter {
  private readonly active = new Map<string, Set<() => void>>();
  private unsubscribe?: () => void;

  constructor(accounts: EmailAccounts, private readonly env: NodeJS.ProcessEnv = process.env) {
    super(accounts);
    this.unsubscribe = accounts.onChange(accountId => this.cancel(accountId));
  }
  override start(emit: (event: EmailReceivedEvent) => Promise<void>): Promise<void> {
    return emailAwait(async () => {
      this.unsubscribe ??= this.accounts.onChange(accountId => this.cancel(accountId));
      await super.start(emit);
    });
  }
  protected async openReceiver(account: EmailAccount, folder: string, signal: () => void): Promise<ReceiveMailbox> {
    const config = account.imap;
    const secret = resolveEmailSecret(config, this.accounts.secrets, this.env);
    const client = new ImapFlow({ host: config.host, port: config.port, secure: config.tls === "implicit", doSTARTTLS: config.tls === "starttls", logger: false,
      auth: { user: config.username, ...(config.auth.type === "oauth2" ? { accessToken: secret } : { pass: secret }) },
      connectionTimeout: account.connectionTimeoutMs, greetingTimeout: account.connectionTimeoutMs, socketTimeout: 0,
      tls: { rejectUnauthorized: true }, maxIdleTime: account.pollingIntervalMs, disableAutoIdle: true });
    client.on("error", signal);
    client.on("close", signal);
    client.on("exists", signal);
    try {
      const command = async <T>(work: () => Promise<T>): Promise<T> => {
        resolveEmailSecret(config, this.accounts.secrets, this.env);
        try { return await this.receiveWork(account, () => client.close(), work); }
        catch (error) { throw normalizedConnectionError(error); }
      };
      await command(async () => { await client.connect(); await client.mailboxOpen(folder, { readOnly: true }); });
      return {
        next: (lower, upper) => command(() => this.nextSearchUid(client, lower, upper, "oldest")),
        snapshot: () => command(async () => {
          await client.noop();
          if (!client.mailbox) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
          const last = client.mailbox.exists ? await client.fetchOne("*", { uid: true }) : undefined;
          return { generation: String(client.mailbox.uidValidity), high: Math.max(client.mailbox.uidNext - 1, last ? last.uid : 0) };
        }),
        read: (lower, upper) => command(async () => {
          const found = await client.search({ uid: `${lower}:${upper}` }, { uid: true });
          if (!Array.isArray(found) || found.length > 100 || new Set(found).size !== found.length || found.some(uid => uid < lower || uid > upper)) throw new EmailError("EMAIL_RESOURCE_LIMIT");
          const messages = [];
          for (const uid of found) {
            const result = await client.fetchOne(String(uid), { uid: true, flags: true, internalDate: true, envelope: true }, { uid: true });
            if (result) messages.push(await receiveOutcome(uid, async () => envelopeSummary(account, folder, String(client.mailbox && client.mailbox.uidValidity), result)));
          }
          return messages;
        }),
        watch: () => { if (client.capabilities.has("IDLE")) void client.idle().catch(signal); },
        close: () => { client.off("exists", signal); client.off("error", signal); client.off("close", signal); client.on("error", () => {}); client.close(); },
      };
    } catch (error) { client.close(); throw normalizedConnectionError(error); }
  }

  private async readMailbox<T>(account: EmailAccount, mailbox: string, read: (client: ImapFlow, generation: string, count: number) => Promise<T>): Promise<T> {
    const config = account.imap;
    const secret = resolveEmailSecret(config, this.accounts.secrets, this.env);
    const client = new ImapFlow({ host: config.host, port: config.port, secure: config.tls === "implicit", doSTARTTLS: config.tls === "starttls", logger: false,
      auth: { user: config.username, ...(config.auth.type === "oauth2" ? { accessToken: secret } : { pass: secret }) },
      connectionTimeout: account.connectionTimeoutMs, greetingTimeout: account.connectionTimeoutMs, socketTimeout: account.connectionTimeoutMs,
      tls: { rejectUnauthorized: true }, disableAutoIdle: true });
    client.on("error", () => {});
    try {
      return await this.bounded(account, () => client.close(), async () => {
        await client.connect();
        let opened;
        try { opened = await client.mailboxOpen(mailbox, { readOnly: true }); }
        catch (error) {
          if ((error as { responseStatus?: string }).responseStatus === "NO") throw new EmailError("EMAIL_INVALID_INPUT");
          throw error;
        }
        return read(client, String(opened.uidValidity), opened.exists);
      });
    } catch (error) { throw normalizedConnectionError(error); }
  }
  private async readMessage(client: ImapFlow, account: EmailAccount, mailbox: string, generation: string, id: number, uid: boolean): Promise<EmailMessage> {
    // BODY.PEEK[]<0.limit> bounds bytes at the provider before a source buffer is allocated.
    const result = await client.fetchOne(String(id), { uid: true, flags: true, internalDate: true, size: true, source: { start: 0, maxLength: EMAIL_SOURCE_LIMIT + 1 } }, { uid });
    if (!result) throw new EmailError("EMAIL_MESSAGE_NOT_FOUND");
    if ((result.size ?? 0) > EMAIL_SOURCE_LIMIT || !result.source || result.source.length > EMAIL_SOURCE_LIMIT) throw new EmailError("EMAIL_RESOURCE_LIMIT");
    return parseMessage(account, mailbox, generation, { uid: result.uid, source: result.source, flags: result.flags ?? new Set(), receivedAt: result.internalDate instanceof Date ? result.internalDate : new Date(0) });
  }
  private async nextSearchUid(client: ImapFlow, lower: number, upper: number, sort: MailQuery["sort"]): Promise<number | undefined> {
    if (lower > upper) return;
    let left = 1;
    let right = client.mailbox ? client.mailbox.exists : 0;
    let candidate: number | undefined;
    // Provider UIDs are monotone in sequence order. Binary lookup skips large UID gaps
    // without an unbounded SEARCH result or a scan of earlier pages.
    for (let probe = 0; left <= right; probe++) {
      if (probe >= 32) throw new EmailError("EMAIL_RESOURCE_LIMIT");
      const middle = Math.floor((left + right) / 2);
      const result = await client.fetchOne(String(middle), { uid: true });
      if (!result) throw new EmailError("EMAIL_CONNECTION_FAILED", true);
      if (sort === "oldest") {
        if (result.uid >= lower) { candidate = result.uid; right = middle - 1; }
        else left = middle + 1;
      } else {
        if (result.uid <= upper) { candidate = result.uid; left = middle + 1; }
        else right = middle - 1;
      }
    }
    if (candidate !== undefined && candidate >= lower && candidate <= upper) return candidate;
  }
  search(input: SearchEmailsInput): Promise<SearchEmailsResult> {
    return emailAwait(async () => {
    await this.accounts.open();
    const account = this.account(input?.accountId);
    const query = searchQuery(input);
    const { mailbox } = query;
    return this.readMailbox(account, mailbox, async (client, generation) => {
      const cursor = decodeCursor(account, query, generation, input.cursor, this.cursorKey);
      const high = cursor?.high ?? (client.mailbox ? client.mailbox.uidNext - 1 : 0);
      const messages = [];
      let last = 0;
      let inspected = 0;
      let lower = query.sort === "oldest" && cursor ? cursor.last + 1 : 1;
      let upper = query.sort === "newest" && cursor ? cursor.last - 1 : high;
      while (lower <= upper) {
        const first = await this.nextSearchUid(client, lower, upper, query.sort);
        if (first === undefined) break;
        const windowLower = query.sort === "oldest" ? first : Math.max(lower, first - 99);
        const windowUpper = query.sort === "oldest" ? Math.min(upper, first + 99) : first;
        const found = await client.search({ uid: `${windowLower}:${windowUpper}` }, { uid: true });
        if (!Array.isArray(found) || found.length > 100 || new Set(found).size !== found.length || found.some(uid => !Number.isSafeInteger(uid) || uid < windowLower || uid > windowUpper)) throw new EmailError("EMAIL_RESOURCE_LIMIT");
        found.sort((a, b) => query.sort === "newest" ? b - a : a - b);
        for (const uid of found) {
          if (++inspected > account.searchWorkLimit) throw new EmailError("EMAIL_RESOURCE_LIMIT");
          const result = await client.fetchOne(String(uid), { uid: true, flags: true, internalDate: true, envelope: true }, { uid: true });
          if (!result) continue;
          const summary = envelopeSummary(account, mailbox, generation, result);
          if (!matchesSearch(summary, query)) continue;
          if (messages.length === query.limit) return { messages, nextCursor: searchCursor(account, query, generation, high, last, this.cursorKey) };
          messages.push(summary);
          last = result.uid;
        }
        if (query.sort === "oldest") lower = windowUpper + 1;
        else upper = windowLower - 1;
      }
      return { messages };
    });
    });
  }
  getMessage(ref: EmailMessageRef): Promise<EmailMessage> {
    return emailAwait(async () => {
    await this.accounts.open();
    const account = this.account(ref?.accountId);
    const decoded = decodeRef(account, ref);
    return this.readMailbox(account, decoded.mailbox, async (client, generation) => {
      if (generation !== decoded.generation) throw new EmailError("EMAIL_STALE_REFERENCE");
      return this.readMessage(client, account, decoded.mailbox, generation, decoded.uid, true);
    });
    });
  }

  protected attachmentSource(account: EmailAccount, ref: EmailMessageRef): Promise<Buffer> {
    return emailAwait(async () => {
    const decoded = decodeRef(account, ref);
    return this.readMailbox(account, decoded.mailbox, async (client, generation) => {
      if (generation !== decoded.generation) throw new EmailError("EMAIL_STALE_REFERENCE");
      const metadata = await client.fetchOne(String(decoded.uid), { size: true }, { uid: true });
      if (!metadata) throw new EmailError("EMAIL_MESSAGE_NOT_FOUND");
      const limit = account.attachmentLimits.downloadBytes;
      if ((metadata.size ?? 0) > limit) throw new EmailError("EMAIL_RESOURCE_LIMIT");
      const fetched = await client.fetchOne(String(decoded.uid), { size: true, source: { start: 0, maxLength: limit + 1 } }, { uid: true });
      if (!fetched) throw new EmailError("EMAIL_MESSAGE_NOT_FOUND");
      if (!fetched.source || (fetched.size ?? 0) > limit || fetched.source.length > limit) throw new EmailError("EMAIL_RESOURCE_LIMIT");
      return fetched.source;
    });
    });
  }

  protected appendSent(account: EmailAccount, mime: Buffer): Promise<void> {
    return emailAwait(async () => {
    const config = account.imap;
    const secret = resolveEmailSecret(config, this.accounts.secrets, this.env);
    const client = new ImapFlow({ host: config.host, port: config.port, secure: config.tls === "implicit", doSTARTTLS: config.tls === "starttls", logger: false,
      auth: { user: config.username, ...(config.auth.type === "oauth2" ? { accessToken: secret } : { pass: secret }) },
      connectionTimeout: account.connectionTimeoutMs, greetingTimeout: account.connectionTimeoutMs, socketTimeout: account.connectionTimeoutMs,
      tls: { rejectUnauthorized: true }, disableAutoIdle: true });
    client.on("error", () => {});
    await this.bounded(account, () => client.close(), async () => {
      await client.connect();
      resolveEmailSecret(config, this.accounts.secrets, this.env);
      try {
        if (!await client.append(account.sentFolder!, mime, ["\\Seen"])) throw new EmailError("EMAIL_CONNECTION_FAILED");
      }
      catch (error) {
        if ((error as { responseStatus?: string }).responseStatus === "NO") throw new EmailError("EMAIL_INVALID_INPUT");
        throw error;
      }
    });
    });
  }

  protected submit(account: EmailAccount, input: SendEmailInput, operationId: string, attachments: PreparedEmailAttachment[], mime?: Buffer): Promise<SendEmailResult> {
    return emailAwait(async () => {
    const config = account.smtp;
    const secret = resolveEmailSecret(config, this.accounts.secrets, this.env);
    let socket: Socket | undefined;
    const transport = nodemailer.createTransport({
      host: config.host, port: config.port, secure: config.tls === "implicit",
      requireTLS: config.tls === "starttls", ignoreTLS: config.tls === "none",
      connectionTimeout: account.connectionTimeoutMs, greetingTimeout: account.connectionTimeoutMs,
      socketTimeout: account.connectionTimeoutMs, logger: false, debug: false,
      tls: { rejectUnauthorized: true }, disableFileAccess: true, disableUrlAccess: true,
      getSocket: (_options: unknown, callback: (error: Error | null, result?: { connection: Socket; secured: boolean }) => void) => {
        let settled = false;
        const connected = (): void => { if (settled) return; settled = true; callback(null, { connection: socket!, secured: config.tls === "implicit" }); };
        socket = config.tls === "implicit"
          ? connectTls({ host: config.host, port: config.port, rejectUnauthorized: true, servername: config.host }, connected)
          : connectTcp({ host: config.host, port: config.port }, connected);
        socket.once("error", error => { if (!settled) { settled = true; callback(error); } });
      },
      auth: config.auth.type === "oauth2" ? { type: "OAuth2", user: config.username, accessToken: secret }
        : { user: config.username, pass: secret },
    } as SMTPTransport.Options);
    try {
      const receipt = await this.bounded(account, () => { socket?.destroy(); transport.close(); }, () => transport.sendMail(mime
        ? { raw: mime, messageId: `<${operationId}@stageflow>`, envelope: { from: input.from!, to: [...input.to, ...input.cc ?? [], ...input.bcc ?? []].map(value => value.address) } }
        : { from: input.from, to: input.to, cc: input.cc, bcc: input.bcc, headers: automaticMessageHeaders,
          subject: input.subject, text: input.text, html: input.html, inReplyTo: input.inReplyTo, references: input.references, attachments, messageId: `<${operationId}@stageflow>` }));
      return { operationId, messageId: receipt.messageId, accepted: receipt.accepted, rejected: receipt.rejected,
        submittedAt: new Date().toISOString() };
    } catch (error) {
      const fault = error as { code?: string; responseCode?: number; command?: string };
      if (fault.code === "EAUTH") throw new EmailError("EMAIL_AUTH_FAILED");
      if (fault.code === "EENVELOPE") throw new EmailError("EMAIL_RECIPIENTS_REJECTED");
      if (fault.responseCode && fault.responseCode >= 400) throw new EmailError("EMAIL_CONNECTION_FAILED", fault.responseCode < 500);
      if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(fault.code ?? "")) throw normalizedConnectionError(error);
      throw new EmailError("EMAIL_SEND_OUTCOME_UNKNOWN");
    } finally { socket?.destroy(); transport.close(); }
    });
  }

  testAccount(accountId: string, protocol: "imap" | "smtp" | "both" = "both"): Promise<EmailAccountStatus> {
    return emailAwait(async () => {
    if (!["imap", "smtp", "both"].includes(protocol)) throw new EmailError("EMAIL_INVALID_INPUT");
    await this.accounts.open();
    const account = this.account(accountId);
    const status = this.status(accountId);
    const tests: Promise<void>[] = [];
    if (protocol !== "smtp") tests.push(this.testImap(account).then(result => {
      status.imap = result.status;
      status.capabilities.idle = result.idle;
    }));
    if (protocol !== "imap") tests.push(this.testSmtp(account).then(result => { status.smtp = result; }));
    await Promise.all(tests);
    if (JSON.stringify(this.account(accountId)) !== JSON.stringify(account)) {
      throw new EmailError("EMAIL_CONNECTION_FAILED", true);
    }
    await this.accounts.recordHealth(status, account);
    return status;
    });
  }

  stop(): Promise<void> {
    return emailAwait(async () => {
    for (const accountId of this.active.keys()) this.cancel(accountId);
    await super.stop();
    this.unsubscribe?.(); this.unsubscribe = undefined;
    await this.submissions.drain();
    });
  }

  private cancel(accountId: string): void {
    for (const cancel of this.active.get(accountId) ?? []) cancel();
  }

  private async receiveWork<T>(account: EmailAccount, close: () => void, work: () => Promise<T>): Promise<T> {
    let cancel!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => { close(); reject(new EmailError("EMAIL_CONNECTION_FAILED", true)); };
    });
    cancelled.catch(() => undefined);
    const active = this.active.get(account.accountId) ?? new Set();
    this.active.set(account.accountId, active); active.add(cancel);
    try { return await emailAwait(() => raceDeadline(work(), cancelled, account.connectionTimeoutMs, close)); }
    finally { active.delete(cancel); if (!active.size) this.active.delete(account.accountId); }
  }

  private bounded<T>(account: EmailAccount, close: () => void, work: () => Promise<T>): Promise<T> {
    let cancel: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => {
        close();
        reject(new EmailError("EMAIL_CONNECTION_FAILED", true));
      };
    });
    cancelled.catch(() => undefined);
    const active = this.active.get(account.accountId) ?? new Set();
    this.active.set(account.accountId, active);
    active.add(cancel);
    return emailAwait(async () => {
    try {
      return await raceDeadline(work(), cancelled, account.connectionTimeoutMs, close);
    } finally {
      close();
      active.delete(cancel);
      if (active.size === 0) this.active.delete(account.accountId);
    }
    });
  }

  private testImap(account: EmailAccount): Promise<{ status: EmailConnectionStatus; idle: boolean }> {
    return emailAwait(async () => {
    let client: ImapFlow | undefined;
    try {
      const config = account.imap;
      const secret = resolveEmailSecret(config, this.accounts.secrets, this.env);
      client = new ImapFlow({
        host: config.host, port: config.port, secure: config.tls === "implicit",
        doSTARTTLS: config.tls === "starttls", logger: false,
        auth: { user: config.username, ...(config.auth.type === "oauth2" ? { accessToken: secret } : { pass: secret }) },
        connectionTimeout: account.connectionTimeoutMs, greetingTimeout: account.connectionTimeoutMs,
        socketTimeout: account.connectionTimeoutMs, tls: { rejectUnauthorized: true },
      });
      client.on("error", () => {});
      const connection = client;
      await this.bounded(account, () => connection.close(), () => connection.connect());
      return { status: connectionStatus(), idle: client.capabilities.has("IDLE") };
    } catch (error) {
      return { status: connectionStatus(error), idle: false };
    }
    });
  }

  private testSmtp(account: EmailAccount): Promise<EmailConnectionStatus> {
    return emailAwait(async () => {
    let transport: ReturnType<typeof nodemailer.createTransport> | undefined;
    let socket: Socket | undefined;
    try {
      const config: EmailConnection = account.smtp;
      const secret = resolveEmailSecret(config, this.accounts.secrets, this.env);
      const options: SMTPTransport.Options = {
        host: config.host, port: config.port, forceAuth: true,
        secure: config.tls === "implicit", requireTLS: config.tls === "starttls",
        ignoreTLS: config.tls === "none", logger: false, debug: false,
        connectionTimeout: account.connectionTimeoutMs, greetingTimeout: account.connectionTimeoutMs,
        socketTimeout: account.connectionTimeoutMs, tls: { rejectUnauthorized: true },
        auth: config.auth.type === "oauth2"
          ? { type: "OAuth2", user: config.username, accessToken: secret }
          : { user: config.username, pass: secret },
        getSocket: (_options, callback) => {
          let settled = false;
          const failed = (error: Error): void => {
            if (settled) return;
            settled = true;
            callback(error);
          };
          const connected = (): void => {
            if (settled) return;
            settled = true;
            callback(null, { connection: socket!, secured: config.tls === "implicit" });
          };
          if (config.tls === "implicit") {
            socket = connectTls({ host: config.host, port: config.port, rejectUnauthorized: true,
              servername: config.host }, connected);
          } else {
            socket = connectTcp({ host: config.host, port: config.port }, connected);
          }
          socket.once("error", failed);
        },
      };
      transport = nodemailer.createTransport(options);
      const connection = transport;
      await this.bounded(account, () => {
        socket?.destroy();
        connection.close();
      }, () => connection.verify());
      return connectionStatus();
    } catch (error) {
      return connectionStatus(error);
    } finally {
      socket?.destroy();
      transport?.close();
    }
    });
  }
}
