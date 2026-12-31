import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { storeRootFor } from "../runstore/paths.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import { MailboxStoreError, type MailboxStore } from "./mailboxStore.js";

/**
 * The local file: `.stageflow/email-events.json` in the scope for `owner`, under `.stageflow/owners/<digest>/` for
 * another owner.
 */
export class FileMailboxStore implements MailboxStore {
  constructor(private readonly options: { owner: OwnerScope }) {}

  /** `get`, without waiting. */
  read(owner: OwnerScope, scope: string): string | undefined {
    const file = this.file(owner, scope);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }

  async get(owner: OwnerScope, scope: string): Promise<string | undefined> {
    return this.read(owner, scope);
  }

  async put(owner: OwnerScope, scope: string, text: string, options: { expected: string | undefined }): Promise<void> {
    if (this.read(owner, scope) !== options.expected) throw new MailboxStoreError("MAILBOX_CONFLICT");
    const file = this.file(owner, scope);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, file);
  }

  private file(owner: OwnerScope, scope: string): string {
    const root = storeRootFor(scope);
    return path.join(sameOwner(owner, this.options.owner) ? root : path.join(root, "owners", ownerSecretsDirName(owner)), "email-events.json");
  }
}

export function createFileMailboxStore(options: { owner: OwnerScope }): FileMailboxStore {
  return new FileMailboxStore(options);
}
