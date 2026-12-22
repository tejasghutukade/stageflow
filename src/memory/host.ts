import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  MEMORY_CARD_MAX,
  MEMORY_DESCRIPTION_MAX,
  MEMORY_KEY_MAX,
  MEMORY_PAGE_CAP,
  isMemoryId,
} from "./ids.js";
import { requestOwnerOr } from "../owner/context.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import {
  MemoryError,
  type MemoryCardHit,
  type MemoryErrorCode,
  type MemoryListItem,
  type MemoryMeta,
  type MemoryRecord,
} from "./errors.js";
import { createFileMemoryStore, type MemoryStorePort } from "./store.js";

export {
  MEMORY_ERROR_CODES,
  MemoryError,
  type MemoryCardHit,
  type MemoryErrorCode,
  type MemoryListItem,
  type MemoryMeta,
  type MemoryRecord,
} from "./errors.js";
export { InMemoryMemoryStore, createFileMemoryStore, ownerMemoriesDir, type MemoryStorePort } from "./store.js";

const MEMORY_SEARCH_MAX = 20;

function memoryAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error => {
        if (cause instanceof MemoryError) return cause;
        if (cause instanceof Error) return cause;
        return new Error(String(cause));
      },
    }),
  );
}

export type MemoryHost = {
  /** Where these memories are kept, for checks that name an owner (validation, agent definitions). */
  readonly store: MemoryStorePort;
  create(input: { id: string; description: string }): Promise<MemoryRecord>;
  list(): Promise<MemoryListItem[]>;
  read(id: string): Promise<string>;
  readMeta(id: string): Promise<MemoryMeta>;
  replace(id: string, body: string): Promise<void>;
  readPreviousCover(id: string): Promise<string>;
  addCard(id: string, key: string, body: string): Promise<void>;
  updateCard(id: string, key: string, body: string): Promise<void>;
  readCard(id: string, key: string): Promise<string>;
  readPreviousCard(id: string, key: string): Promise<string>;
  listCards(id: string): Promise<string[]>;
  searchCards(id: string, query: string): Promise<MemoryCardHit[]>;
  deleteCard(id: string, key: string): Promise<void>;
};

export function memoryHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.STAGEFLOW_HOME?.trim();
  if (raw) return raw;
  return globalStageflowHome();
}

/** The owner a memory call acts for when none is given: the request's or run's owner, else the local owner (the CLI). */
export function currentMemoryOwner(): OwnerScope {
  return requestOwnerOr(LOCAL_OWNER);
}

function checkId(id: string): void {
  if (!isMemoryId(id)) throw new MemoryError("MEMORY_INVALID_ID");
}

function checkDescription(description: string): string {
  const text = typeof description === "string" ? description.trim() : "";
  if (text.length < 1 || text.length > MEMORY_DESCRIPTION_MAX) {
    throw new MemoryError("MEMORY_INVALID_DESCRIPTION");
  }
  return text;
}

function checkBody(body: string): void {
  if (typeof body !== "string" || body.length > MEMORY_PAGE_CAP) throw new MemoryError("MEMORY_TOO_LARGE");
}

function checkKey(key: string): string {
  if (typeof key !== "string") throw new MemoryError("MEMORY_INVALID_KEY");
  const text = key.trim();
  if (text.length < 1 || text.length > MEMORY_KEY_MAX) throw new MemoryError("MEMORY_INVALID_KEY");
  return text;
}

export type MemoryInspection = { ok: true; meta: MemoryMeta } | { ok: false; code: MemoryErrorCode };

/** Whether `owner` has a readable memory `id` in `store`. */
export async function inspectMemory(store: MemoryStorePort, owner: OwnerScope, id: string): Promise<MemoryInspection> {
  if (!isMemoryId(id)) return { ok: false, code: "MEMORY_INVALID_ID" };
  try {
    const meta = await store.get(owner, id);
    return meta ? { ok: true, meta } : { ok: false, code: "MEMORY_NOT_FOUND" };
  } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : "MEMORY_UNREADABLE" };
  }
}

function snippetFor(key: string, body: string, query: string): string {
  const needle = query.toLowerCase();
  const bodyAt = body.toLowerCase().indexOf(needle);
  const source = bodyAt >= 0 ? body : key;
  const at = bodyAt >= 0 ? bodyAt : source.toLowerCase().indexOf(needle);
  if (at < 0) return source.slice(0, 80);
  const start = Math.max(0, at - 40);
  const end = Math.min(source.length, at + needle.length + 40);
  return source.slice(start, end);
}

/**
 * Memories in `store`, each call for the owner it acts for (`owner()`, default the request's or run's owner, else
 * the local owner). One owner never lists, reads, attaches or overwrites another owner's memories. Every check
 * (ids, sizes, the card limit) is made here, so a store only keeps what it is given.
 */
export function createMemoryHostOn(store: MemoryStorePort, owner: () => OwnerScope = currentMemoryOwner): MemoryHost {
  const metaOf = async (who: OwnerScope, id: string): Promise<MemoryMeta> => {
    checkId(id);
    const meta = await store.get(who, id);
    if (!meta) throw new MemoryError("MEMORY_NOT_FOUND");
    return meta;
  };
  return {
    store,
    create(input) {
      return memoryAwait(async () => {
        checkId(input.id);
        const description = checkDescription(input.description);
        if (!(await store.create(owner(), { id: input.id, description }))) throw new MemoryError("MEMORY_EXISTS");
        return { id: input.id, description, body: "" };
      });
    },

    list() {
      return memoryAwait(async () => {
        const who = owner();
        const metas: MemoryListItem[] = [];
        for (const meta of await store.list(who)) {
          metas.push({ id: meta.id, description: meta.description, cardCount: (await store.cards(who, meta.id)).length });
        }
        metas.sort((a, b) => a.id.localeCompare(b.id));
        return metas;
      });
    },

    read(id) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        return (await store.readCover(who, id)).body;
      });
    },

    readMeta(id) {
      return memoryAwait(() => metaOf(owner(), id));
    },

    replace(id, body) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        checkBody(body);
        await store.writeCover(who, id, body);
      });
    },

    readPreviousCover(id) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        const previous = (await store.readCover(who, id)).previous;
        if (previous === undefined) throw new MemoryError("MEMORY_NO_PREVIOUS");
        return previous;
      });
    },

    addCard(id, key, body) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        const trimmed = checkKey(key);
        checkBody(body);
        if (await store.readCard(who, id, trimmed)) throw new MemoryError("MEMORY_CARD_EXISTS");
        if ((await store.cards(who, id)).length >= MEMORY_CARD_MAX) throw new MemoryError("MEMORY_TOO_MANY_CARDS");
        if (!(await store.putCard(who, id, trimmed, body, "create"))) throw new MemoryError("MEMORY_CARD_EXISTS");
      });
    },

    updateCard(id, key, body) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        const trimmed = checkKey(key);
        checkBody(body);
        if (!(await store.putCard(who, id, trimmed, body, "update"))) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
      });
    },

    readCard(id, key) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        const card = await store.readCard(who, id, checkKey(key));
        if (!card) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
        return card.body;
      });
    },

    readPreviousCard(id, key) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        const card = await store.readCard(who, id, checkKey(key));
        if (card?.previous === undefined) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
        return card.previous;
      });
    },

    listCards(id) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        const keys = (await store.cards(who, id)).map((card) => card.key);
        keys.sort((a, b) => a.localeCompare(b));
        return keys;
      });
    },

    searchCards(id, query) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        if (typeof query !== "string" || query.length === 0) return [];
        const needle = query.toLowerCase();
        const hits: MemoryCardHit[] = [];
        for (const card of await store.cards(who, id)) {
          if (!card.key.toLowerCase().includes(needle) && !card.body.toLowerCase().includes(needle)) continue;
          hits.push({ key: card.key, snippet: snippetFor(card.key, card.body, query) });
        }
        hits.sort((a, b) => a.key.localeCompare(b.key));
        return hits.slice(0, MEMORY_SEARCH_MAX);
      });
    },

    deleteCard(id, key) {
      return memoryAwait(async () => {
        const who = owner();
        await metaOf(who, id);
        if (!(await store.deleteCard(who, id, checkKey(key)))) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
      });
    },
  };
}

/** Memories in today's folders under `home`. */
export function createMemoryHost(home: string, owner: () => OwnerScope = currentMemoryOwner): MemoryHost {
  return createMemoryHostOn(createFileMemoryStore(home), owner);
}

/** Memories in `store` when one is given (a Host's), else the folders under `$STAGEFLOW_HOME`. */
export function memoryHostFor(env: NodeJS.ProcessEnv = process.env, owner?: () => OwnerScope, store?: MemoryStorePort): MemoryHost {
  return createMemoryHostOn(store ?? createFileMemoryStore(memoryHome(env)), owner);
}

/** The store memory calls use: the Host's when it has one, else the folders under `$STAGEFLOW_HOME`. */
export function memoryStoreOr(store: MemoryStorePort | undefined, env: NodeJS.ProcessEnv = process.env): MemoryStorePort {
  return store ?? createFileMemoryStore(memoryHome(env));
}
