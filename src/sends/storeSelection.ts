import { createFileMailboxStore } from "../email/fileMailboxStore.js";
import { MailboxStoreError, type MailboxStore } from "../email/mailboxStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { createFileSendLedgerStore } from "./fileSendLedgerStore.js";
import { SendLedgerStoreError, type SendLedgerScope, type SendLedgerStore } from "./sendLedgerStore.js";

type Stores = { sends?: SendLedgerStore; mailboxes?: MailboxStore };

let injected: Stores = {};
/** `injected`, with every failure reduced to the store's own error. */
let guarded: Stores = {};
/** Hosts holding the current choice. */
let holders = 0;

export const SEND_STORES_CONFLICT =
  "another Host in this process keeps its send records or mailbox progress in different stores; close it first";

/**
 * Claims where this process keeps send records and mailbox progress for one Host: the stores, or the files for each
 * one left out. Returns the release, which is safe to call more than once.
 */
export function claimSendStores(stores: Stores): () => void {
  if (holders > 0 && (injected.sends !== stores.sends || injected.mailboxes !== stores.mailboxes)) {
    throw new Error(SEND_STORES_CONFLICT);
  }
  if (holders === 0) {
    injected = { sends: stores.sends, mailboxes: stores.mailboxes };
    guarded = {
      ...(stores.sends ? { sends: guardSends(stores.sends) } : {}),
      ...(stores.mailboxes ? { mailboxes: guardMailboxes(stores.mailboxes) } : {}),
    };
  }
  holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders === 0) injected = guarded = {};
  };
}

/** The injected store, else `owner`'s local file for `of`, read now. */
export function sendLedgerStore(owner: OwnerScope, of: SendLedgerScope): SendLedgerStore {
  if (guarded.sends) return guarded.sends;
  const files = createFileSendLedgerStore({ owner });
  files.load(owner, of);
  return files;
}

/** The injected store, else `owner`'s local file. */
export function mailboxStore(owner: OwnerScope): MailboxStore {
  return guarded.mailboxes ?? createFileMailboxStore({ owner });
}

function guardSends(store: SendLedgerStore): SendLedgerStore {
  const coded = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw new SendLedgerStoreError(error instanceof SendLedgerStoreError ? error.code : "SEND_LEDGER_STORAGE_FAILED");
    }
  };
  return {
    reserve: (owner, key, reservation) => coded(() => store.reserve(owner, key, reservation)),
    settle: (owner, key, operationId, outcome) => coded(() => store.settle(owner, key, operationId, outcome)),
    list: (owner, of) => coded(() => store.list(owner, of)),
    prune: (owner, of, before) => coded(() => store.prune(owner, of, before)),
  };
}

function guardMailboxes(store: MailboxStore): MailboxStore {
  const coded = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw new MailboxStoreError(error instanceof MailboxStoreError ? error.code : "MAILBOX_STORAGE_FAILED");
    }
  };
  return {
    get: (owner, scope) => coded(() => store.get(owner, scope)),
    put: (owner, scope, text, options) => coded(() => store.put(owner, scope, text, options)),
  };
}
