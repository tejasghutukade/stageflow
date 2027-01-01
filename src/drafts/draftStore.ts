import type { OwnerScope } from "../owner/ownerScope.js";

/**
 * What a record of the drafts store is: an Agent Author session, a Workshop chat session, a Workshop build or
 * autosave, a Guide thread, or a preference of one owner.
 */
export type DraftKind =
  | "author_session"
  | "workshop_session"
  | "workshop_build"
  | "workshop_autosave"
  | "guide_thread"
  | "preference";

/** A JSON object, kept as it was given. */
export type DraftRecord = { [key: string]: unknown };

/**
 * Drafts and chats, per owner and kind. A Host whose disk does not outlive it passes its own
 * (`createHost({ stores: { drafts } })`); `defineDraftStoreConformance` checks one.
 *
 * An id is any non-empty string, and may hold `/` (a Workshop autosave's id is its pipeline path). The same id under
 * another owner or another kind is another record. Workshop builds and autosaves belong to a project root rather than
 * to a person, so the Host keeps them all as its Host owner's and filters them by root itself.
 */
export interface DraftStorePort {
  /** `owner`'s record, or undefined when `owner` has none of this kind with this id. */
  get(owner: OwnerScope, kind: DraftKind, id: string): Promise<DraftRecord | undefined>;
  /** Saves `record` as `owner`'s, replacing the record of the same kind and id. */
  put(owner: OwnerScope, kind: DraftKind, id: string, record: DraftRecord): Promise<void>;
  /** Removes `owner`'s record; false when it had none. */
  delete(owner: OwnerScope, kind: DraftKind, id: string): Promise<boolean>;
  /** Every record of `owner` of this kind, in any order. */
  list(owner: OwnerScope, kind: DraftKind): Promise<DraftRecord[]>;
}

/** Drafts and chats in memory: for tests and for a Host that keeps them elsewhere. */
export class MemoryDraftStore implements DraftStorePort {
  private readonly rows = new Map<string, Map<string, string>>();

  private of(owner: OwnerScope, kind: DraftKind): Map<string, string> {
    const key = `${owner.id}\n${kind}`;
    let rows = this.rows.get(key);
    if (!rows) this.rows.set(key, (rows = new Map()));
    return rows;
  }

  async get(owner: OwnerScope, kind: DraftKind, id: string): Promise<DraftRecord | undefined> {
    const found = this.of(owner, kind).get(id);
    return found === undefined ? undefined : (JSON.parse(found) as DraftRecord);
  }

  async put(owner: OwnerScope, kind: DraftKind, id: string, record: DraftRecord): Promise<void> {
    this.of(owner, kind).set(id, JSON.stringify(record));
  }

  async delete(owner: OwnerScope, kind: DraftKind, id: string): Promise<boolean> {
    return this.of(owner, kind).delete(id);
  }

  async list(owner: OwnerScope, kind: DraftKind): Promise<DraftRecord[]> {
    return [...this.of(owner, kind).values()].map((row) => JSON.parse(row) as DraftRecord);
  }
}
