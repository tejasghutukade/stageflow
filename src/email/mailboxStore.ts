import type { OwnerScope } from "../owner/ownerScope.js";

export type MailboxStoreErrorCode = "MAILBOX_CONFLICT" | "MAILBOX_STORAGE_FAILED";

/** The only error a store needs to throw. The message is the code: a driver's text could name a URL or a value. */
export class MailboxStoreError extends Error {
  constructor(readonly code: MailboxStoreErrorCode) {
    super(code);
    this.name = "MailboxStoreError";
  }
}

/**
 * How far each mailbox of a project was read, and the received records that go with it: one text per owner and scope
 * (the project root), as `.stageflow/email-events.json` holds it. It holds message metadata, never message text.
 */
export interface MailboxStore {
  /** The saved text, or undefined when there is none. */
  get(owner: OwnerScope, scope: string): Promise<string | undefined>;
  /**
   * Saves `text`. `expected` is the text the caller last read (undefined: there was none); when the stored text is no
   * longer that, this throws `MailboxStoreError("MAILBOX_CONFLICT")` and changes nothing. The comparison and the
   * write are one atomic step.
   */
  put(owner: OwnerScope, scope: string, text: string, options: { expected: string | undefined }): Promise<void>;
}
