import { copyFile, link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runEffect } from "../effect/runEffect.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import { MEMORY_DESCRIPTION_MAX, isMemoryId, memoryCardFileName } from "./ids.js";
import { MemoryError, type MemoryErrorCode, type MemoryMeta } from "./errors.js";

/** A card as stored: its key and its text. */
export type MemoryCard = { key: string; body: string };

/** A cover or a card: the current text, and the copy kept from before the last write. */
export type MemoryText = { body: string; previous?: string };

/**
 * Where memories are kept, per owner. Storage only: ids, sizes, the card limit and search are checked by Core
 * (`createMemoryHostOn`) before a call reaches the store, so every store behaves the same.
 *
 * Calls other than `create`, `get` and `list` are made only for a memory `get` has just found; a store may answer
 * any of them for a missing memory with `MemoryError("MEMORY_NOT_FOUND")`.
 */
export interface MemoryStorePort {
  /** Adds a memory with an empty cover. `false` when the owner already has a memory with that id. */
  create(owner: OwnerScope, meta: MemoryMeta): Promise<boolean>;
  /** One memory's id and description, or `undefined` when the owner has none with that id. */
  get(owner: OwnerScope, id: string): Promise<MemoryMeta | undefined>;
  /** The owner's memories, in any order. */
  list(owner: OwnerScope): Promise<MemoryMeta[]>;
  readCover(owner: OwnerScope, id: string): Promise<MemoryText>;
  /** Replaces the cover, keeping the text it replaces as `previous`. */
  writeCover(owner: OwnerScope, id: string, body: string): Promise<void>;
  /** The memory's current cards, in any order. */
  cards(owner: OwnerScope, id: string): Promise<MemoryCard[]>;
  /** One card, or `undefined` when the memory has no card with that key. */
  readCard(owner: OwnerScope, id: string, key: string): Promise<MemoryText | undefined>;
  /**
   * `create` adds the card and answers `false` when the key is taken. `update` replaces it, keeping the text it
   * replaces as `previous`, and answers `false` when there is no such card.
   */
  putCard(owner: OwnerScope, id: string, key: string, body: string, mode: "create" | "update"): Promise<boolean>;
  /** Removes the card and its previous copy. `false` when there is no such card. */
  deleteCard(owner: OwnerScope, id: string, key: string): Promise<boolean>;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Files: `$STAGEFLOW_HOME/memories/<id>/` for the local owner, `.../memories/.owners/<owner id>/<id>/` otherwise. */

const CARD_FILE = /^[0-9a-f]{64}$/;
const COVER = "body.md";
const COVER_PREVIOUS = ".body.md.prev";

/** Other owners' memories live here, under the memories folder, so the bash guard on that folder covers them too. */
const OWNERS_DIR = ".owners";

/**
 * The folder holding one owner's memories. The local owner's are `$STAGEFLOW_HOME/memories/<id>`, as before;
 * any other owner's are `$STAGEFLOW_HOME/memories/.owners/<owner id>/<id>` (an owner id is a safe path segment,
 * and `.owners` is never a memory id).
 */
export function ownerMemoriesDir(home: string, owner: OwnerScope): string {
  const root = path.join(home, "memories");
  return owner.id === LOCAL_OWNER.id ? root : path.join(root, OWNERS_DIR, owner.id);
}

function fileAwait<A>(run: () => Promise<A>): Promise<A> {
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

type InspectResult = { ok: true; meta: MemoryMeta } | { ok: false; code: MemoryErrorCode };

function inspectYaml(id: string, text: string): InspectResult {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    return { ok: false, code: "MEMORY_UNREADABLE" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "MEMORY_UNREADABLE" };
  }
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1) return { ok: false, code: "MEMORY_UNREADABLE" };
  if (doc.id !== id) return { ok: false, code: "MEMORY_MISMATCH" };
  if (typeof doc.description !== "string" || doc.description.trim().length < 1 || doc.description.trim().length > MEMORY_DESCRIPTION_MAX) {
    return { ok: false, code: "MEMORY_UNREADABLE" };
  }
  return { ok: true, meta: { id, description: doc.description.trim() } };
}

function inspectMemoryIn(root: string, id: string): InspectResult {
  if (!isMemoryId(id)) return { ok: false, code: "MEMORY_INVALID_ID" };
  let text: string;
  try {
    text = readFileSync(path.join(root, id, "memory.yaml"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, code: "MEMORY_NOT_FOUND" };
    return { ok: false, code: "MEMORY_UNREADABLE" };
  }
  return inspectYaml(id, text);
}

function encodeCard(key: string, body: string): string {
  return JSON.stringify({ key, body });
}

function decodeCard(text: string): MemoryCard {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new MemoryError("MEMORY_UNREADABLE");
  }
  if (typeof raw !== "object" || raw === null) throw new MemoryError("MEMORY_UNREADABLE");
  const key = (raw as { key?: unknown }).key;
  const body = (raw as { body?: unknown }).body;
  if (typeof key !== "string" || typeof body !== "string") throw new MemoryError("MEMORY_UNREADABLE");
  return { key, body };
}

/** A kept copy is either the text or absent. Cover and card files share this. */
function readKept(file: string): Promise<string | null> {
  return fileAwait(async () => {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new MemoryError("MEMORY_UNREADABLE");
    }
  });
}

async function readCardFile(file: string): Promise<MemoryCard | undefined> {
  const text = await readKept(file);
  return text === null ? undefined : decodeCard(text);
}

function cardPaths(dir: string, key: string): { current: string; previous: string; name: string } {
  const name = memoryCardFileName(key);
  return { name, current: path.join(dir, name), previous: path.join(dir, `.${name}.prev`) };
}

function tempPath(dir: string, name: string): string {
  return path.join(dir, `.${name}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
}

/** Writes `name` only if it is not there yet; `false` when it is. */
function commitNew(dir: string, name: string, content: string): Promise<boolean> {
  return fileAwait(async () => {
    const tmp = tempPath(dir, name);
    const dest = path.join(dir, name);
    try {
      await writeFile(tmp, content, "utf8");
      try {
        await link(tmp, dest);
        await rm(tmp, { force: true });
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code === "EEXIST") {
          await rm(tmp, { force: true });
          return false;
        }
        await copyFile(tmp, dest);
        await rm(tmp, { force: true });
      }
      return true;
    } catch (error) {
      await rm(tmp, { force: true });
      if (error instanceof MemoryError) throw error;
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw new MemoryError("MEMORY_UNREADABLE");
    }
  });
}

function commitReplacing(dir: string, name: string, previousName: string, content: string): Promise<void> {
  return fileAwait(async () => {
    const tmp = tempPath(dir, name);
    try {
      await writeFile(tmp, content, "utf8");
      try {
        await copyFile(path.join(dir, name), path.join(dir, previousName));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await rename(tmp, path.join(dir, name));
    } catch (error) {
      await rm(tmp, { force: true });
      if (error instanceof MemoryError) throw error;
      throw new MemoryError("MEMORY_UNREADABLE");
    }
  });
}

/** Today's memory folders under `home` (`$STAGEFLOW_HOME`), unchanged on disk. The default store. */
export function createFileMemoryStore(home: string): MemoryStorePort {
  const dirOf = (owner: OwnerScope, id: string) => path.join(ownerMemoriesDir(home, owner), id);

  const cards = (owner: OwnerScope, id: string): Promise<MemoryCard[]> =>
    fileAwait(async () => {
      const dir = dirOf(owner, id);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MemoryError("MEMORY_NOT_FOUND");
        throw new MemoryError("MEMORY_UNREADABLE");
      }
      const found: MemoryCard[] = [];
      for (const name of names) {
        if (!CARD_FILE.test(name)) continue;
        const card = await readCardFile(path.join(dir, name));
        if (card) found.push(card);
      }
      return found;
    });

  return {
    create(owner, meta) {
      return fileAwait(async () => {
        const root = ownerMemoriesDir(home, owner);
        const dir = path.join(root, meta.id);
        await mkdir(root, { recursive: true });
        try {
          await mkdir(dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
        const yaml = stringifyYaml({ id: meta.id, version: 1, description: meta.description }, { lineWidth: 0 });
        try {
          await writeFile(path.join(dir, "memory.yaml"), yaml, "utf8");
          await writeFile(path.join(dir, COVER), "", "utf8");
        } catch (error) {
          await rm(dir, { recursive: true, force: true });
          throw error;
        }
        return true;
      });
    },

    async get(owner, id) {
      const inspected = inspectMemoryIn(ownerMemoriesDir(home, owner), id);
      if (inspected.ok) return inspected.meta;
      if (inspected.code === "MEMORY_NOT_FOUND" || inspected.code === "MEMORY_INVALID_ID") return undefined;
      throw new MemoryError(inspected.code);
    },

    list(owner) {
      return fileAwait(async () => {
        const root = ownerMemoriesDir(home, owner);
        let names: string[];
        try {
          names = await readdir(root);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
        const metas: MemoryMeta[] = [];
        for (const name of names) {
          const inspected = inspectMemoryIn(root, name);
          if (inspected.ok) metas.push(inspected.meta);
        }
        return metas;
      });
    },

    readCover(owner, id) {
      return fileAwait(async () => {
        const dir = dirOf(owner, id);
        let body: string;
        try {
          body = await readFile(path.join(dir, COVER), "utf8");
        } catch {
          throw new MemoryError("MEMORY_UNREADABLE");
        }
        const previous = await readKept(path.join(dir, COVER_PREVIOUS));
        return previous === null ? { body } : { body, previous };
      });
    },

    writeCover(owner, id, body) {
      return commitReplacing(dirOf(owner, id), COVER, COVER_PREVIOUS, body);
    },

    cards,

    readCard(owner, id, key) {
      return fileAwait(async () => {
        const paths = cardPaths(dirOf(owner, id), key);
        const current = await readCardFile(paths.current);
        if (!current) return undefined;
        const previous = await readCardFile(paths.previous);
        return previous ? { body: current.body, previous: previous.body } : { body: current.body };
      });
    },

    putCard(owner, id, key, body, mode) {
      return fileAwait(async () => {
        const dir = dirOf(owner, id);
        const paths = cardPaths(dir, key);
        const exists = (await readCardFile(paths.current)) !== undefined;
        if (mode === "create") return exists ? false : commitNew(dir, paths.name, encodeCard(key, body));
        if (!exists) return false;
        await commitReplacing(dir, paths.name, `.${paths.name}.prev`, encodeCard(key, body));
        return true;
      });
    },

    deleteCard(owner, id, key) {
      return fileAwait(async () => {
        const paths = cardPaths(dirOf(owner, id), key);
        if (!(await readCardFile(paths.current))) return false;
        try {
          await rm(paths.current, { force: true });
          await rm(paths.previous, { force: true });
        } catch {
          throw new MemoryError("MEMORY_UNREADABLE");
        }
        return true;
      });
    },
  };
}

/* ------------------------------------------------------------------------------------------------------------ */

type HeldMemory = { meta: MemoryMeta; cover: MemoryText; cards: Map<string, MemoryText> };

/** Memories kept in this process only, for tests and for a Host that does not need them to last. */
export class InMemoryMemoryStore implements MemoryStorePort {
  private readonly owners = new Map<string, Map<string, HeldMemory>>();

  private memories(owner: OwnerScope): Map<string, HeldMemory> {
    let held = this.owners.get(owner.id);
    if (!held) {
      held = new Map();
      this.owners.set(owner.id, held);
    }
    return held;
  }

  private held(owner: OwnerScope, id: string): HeldMemory {
    const memory = this.memories(owner).get(id);
    if (!memory) throw new MemoryError("MEMORY_NOT_FOUND");
    return memory;
  }

  async create(owner: OwnerScope, meta: MemoryMeta): Promise<boolean> {
    const memories = this.memories(owner);
    if (memories.has(meta.id)) return false;
    memories.set(meta.id, { meta: { ...meta }, cover: { body: "" }, cards: new Map() });
    return true;
  }

  async get(owner: OwnerScope, id: string): Promise<MemoryMeta | undefined> {
    const memory = this.memories(owner).get(id);
    return memory ? { ...memory.meta } : undefined;
  }

  async list(owner: OwnerScope): Promise<MemoryMeta[]> {
    return [...this.memories(owner).values()].map((memory) => ({ ...memory.meta }));
  }

  async readCover(owner: OwnerScope, id: string): Promise<MemoryText> {
    return { ...this.held(owner, id).cover };
  }

  async writeCover(owner: OwnerScope, id: string, body: string): Promise<void> {
    const memory = this.held(owner, id);
    memory.cover = { body, previous: memory.cover.body };
  }

  async cards(owner: OwnerScope, id: string): Promise<MemoryCard[]> {
    return [...this.held(owner, id).cards.entries()].map(([key, text]) => ({ key, body: text.body }));
  }

  async readCard(owner: OwnerScope, id: string, key: string): Promise<MemoryText | undefined> {
    const card = this.held(owner, id).cards.get(key);
    return card ? { ...card } : undefined;
  }

  async putCard(owner: OwnerScope, id: string, key: string, body: string, mode: "create" | "update"): Promise<boolean> {
    const cards = this.held(owner, id).cards;
    const current = cards.get(key);
    if (mode === "create") {
      if (current) return false;
      cards.set(key, { body });
      return true;
    }
    if (!current) return false;
    cards.set(key, { body, previous: current.body });
    return true;
  }

  async deleteCard(owner: OwnerScope, id: string, key: string): Promise<boolean> {
    return this.held(owner, id).cards.delete(key);
  }
}
