import type { OwnerScope } from "../owner/ownerScope.js";
import { MailboxStoreError, type MailboxStore } from "./mailboxStore.js";

/** Mailbox progress in memory, for tests and for an embedding Host that keeps nothing across restarts. */
export class MemoryMailboxStore implements MailboxStore {
  private readonly texts = new Map<string, string>();

  async get(owner: OwnerScope, scope: string): Promise<string | undefined> {
    return this.texts.get(JSON.stringify([owner.id, scope]));
  }

  async put(owner: OwnerScope, scope: string, text: string, options: { expected: string | undefined }): Promise<void> {
    const id = JSON.stringify([owner.id, scope]);
    if (this.texts.get(id) !== options.expected) throw new MailboxStoreError("MAILBOX_CONFLICT");
    this.texts.set(id, text);
  }
}
