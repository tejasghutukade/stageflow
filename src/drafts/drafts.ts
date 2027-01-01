import { requestOwnerOr } from "../owner/context.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import type { DraftStorePort } from "./draftStore.js";
import { createFileDraftStore } from "./fileDraftStore.js";

/** One owner's view of the drafts store. */
export type Drafts = {
  store: DraftStorePort;
  /** Whose chat sessions, Guide threads and preferences these are. */
  owner: OwnerScope;
  /** Builds and autosaves are kept as this owner's and filtered by project root. */
  hostOwner: OwnerScope;
  /** Serialises a read followed by a write of one record. Shared by every view of a Host's store. */
  exclusive<T>(key: string, fn: () => Promise<T>): Promise<T>;
};

/** A `Drafts`, or the directory of a local install's files. */
export type DraftsSource = Drafts | string;

export type DraftsHost = {
  /** The request's owner's view; the Host owner's for work no request starts. */
  current(): Drafts;
};

export function createDraftsHost(options: { store?: DraftStorePort; hostOwner: OwnerScope }): DraftsHost {
  const store = options.store ?? createFileDraftStore({ hostOwner: options.hostOwner });
  const exclusive = exclusiveByKey();
  return {
    current: () => ({ store, owner: requestOwnerOr(options.hostOwner), hostOwner: options.hostOwner, exclusive }),
  };
}

export function openDrafts(source: DraftsSource): Drafts {
  if (typeof source !== "string") return source;
  return {
    store: createFileDraftStore({ home: source }),
    owner: LOCAL_OWNER,
    hostOwner: LOCAL_OWNER,
    exclusive: exclusiveByKey(),
  };
}

/** A promise chain per key: each `fn` runs in the async context (owner, workshop roots) of its own caller. */
function exclusiveByKey(): Drafts["exclusive"] {
  const tails = new Map<string, Promise<unknown>>();
  return (key, fn) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
}
