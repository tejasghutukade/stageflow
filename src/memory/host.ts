import { copyFile, link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runEffect } from "../effect/runEffect.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  MEMORY_CARD_MAX,
  MEMORY_DESCRIPTION_MAX,
  MEMORY_KEY_MAX,
  MEMORY_PAGE_CAP,
  isMemoryId,
  memoryCardFileName,
} from "./ids.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { requestOwnerOr } from "../owner/context.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";

const MEMORY_SEARCH_MAX = 20;
const CARD_FILE = /^[0-9a-f]{64}$/;
const COVER_PREVIOUS = ".body.md.prev";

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

export const MEMORY_ERROR_CODES = [
  "MEMORY_INVALID_ID",
  "MEMORY_INVALID_DESCRIPTION",
  "MEMORY_INVALID_KEY",
  "MEMORY_EXISTS",
  "MEMORY_NOT_FOUND",
  "MEMORY_NO_PREVIOUS",
  "MEMORY_CARD_EXISTS",
  "MEMORY_CARD_NOT_FOUND",
  "MEMORY_TOO_MANY_CARDS",
  "MEMORY_MISMATCH",
  "MEMORY_UNREADABLE",
  "MEMORY_TOO_LARGE",
  "MEMORY_NOT_ATTACHED",
] as const;

export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[number];

export class MemoryError extends Error {
  declare readonly _tag: "MemoryError";
  readonly code: MemoryErrorCode;

  constructor(code: MemoryErrorCode) {
    super(code);
    this.name = "MemoryError";
    this.code = code;
  }
}

defineErrorTag(MemoryError, "MemoryError");

export type MemoryMeta = { id: string; description: string };

export type MemoryListItem = MemoryMeta & { cardCount: number };

export type MemoryRecord = MemoryMeta & { body: string };

export type MemoryCardHit = { key: string; snippet: string };

export type MemoryHost = {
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

/** The owner a memory call acts for when none is given: the request's or run's owner, else the local owner (the CLI). */
export function currentMemoryOwner(): OwnerScope {
  return requestOwnerOr(LOCAL_OWNER);
}

function memoryDirIn(root: string, id: string): string {
  return path.join(root, id);
}

function checkId(id: string): void {
  if (!isMemoryId(id)) throw new MemoryError("MEMORY_INVALID_ID");
}

function checkDescription(description: string): string {
  const text = description.trim();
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

type InspectResult = { ok: true; meta: MemoryMeta } | { ok: false; code: MemoryErrorCode };

/** Whether `owner`'s memory `id` exists and is readable. `owner` defaults to `currentMemoryOwner()`. */
export function inspectMemorySync(home: string, id: string, owner: OwnerScope = currentMemoryOwner()): InspectResult {
  return inspectMemoryIn(ownerMemoriesDir(home, owner), id);
}

function inspectMemoryIn(root: string, id: string): InspectResult {
  if (!isMemoryId(id)) return { ok: false, code: "MEMORY_INVALID_ID" };
  const file = path.join(memoryDirIn(root, id), "memory.yaml");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, code: "MEMORY_NOT_FOUND" };
    return { ok: false, code: "MEMORY_UNREADABLE" };
  }
  return inspectYaml(id, text);
}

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

function readMetaAt(root: string, id: string): Promise<MemoryMeta> {
  return memoryAwait(async () => {
    checkId(id);
    const file = path.join(memoryDirIn(root, id), "memory.yaml");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new MemoryError("MEMORY_NOT_FOUND");
      throw new MemoryError("MEMORY_UNREADABLE");
    }
    const inspected = inspectYaml(id, text);
    if (!inspected.ok) throw new MemoryError(inspected.code);
    return inspected.meta;
  });
}

type CardFile = { key: string; body: string };

function encodeCard(key: string, body: string): string {
  return JSON.stringify({ key, body });
}

function decodeCard(text: string): CardFile {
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
  return memoryAwait(async () => {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new MemoryError("MEMORY_UNREADABLE");
    }
  });
}

function readCardFile(file: string): Promise<CardFile | undefined> {
  return memoryAwait(async () => {
    const text = await readKept(file);
    if (text === null) return undefined;
    return decodeCard(text);
  });
}

function cardPaths(dir: string, key: string): { current: string; previous: string; name: string } {
  const name = memoryCardFileName(key);
  return {
    name,
    current: path.join(dir, name),
    previous: path.join(dir, `.${name}.prev`),
  };
}

function tempPath(dir: string, name: string): string {
  return path.join(dir, `.${name}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
}

function commitNew(dir: string, name: string, content: string): Promise<void> {
  return memoryAwait(async () => {
    const tmp = tempPath(dir, name);
    const dest = path.join(dir, name);
    try {
      await writeFile(tmp, content, "utf8");
      try {
        await link(tmp, dest);
        await rm(tmp, { force: true });
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code === "EEXIST") throw new MemoryError("MEMORY_CARD_EXISTS");
        await copyFile(tmp, dest);
        await rm(tmp, { force: true });
      }
    } catch (error) {
      await rm(tmp, { force: true });
      if (error instanceof MemoryError) throw error;
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new MemoryError("MEMORY_CARD_EXISTS");
      throw new MemoryError("MEMORY_UNREADABLE");
    }
  });
}

function commitReplacing(dir: string, name: string, previousName: string, content: string): Promise<void> {
  return memoryAwait(async () => {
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

function currentCards(dir: string): Promise<CardFile[]> {
  return memoryAwait(async () => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MemoryError("MEMORY_NOT_FOUND");
      throw new MemoryError("MEMORY_UNREADABLE");
    }
    const cards: CardFile[] = [];
    for (const name of names) {
      if (!CARD_FILE.test(name)) continue;
      const card = await readCardFile(path.join(dir, name));
      if (card) cards.push(card);
    }
    return cards;
  });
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
 * Memories under `home`, each call in the folder of the owner it acts for (`owner()`, default the request's or run's
 * owner, else the local owner). One owner never lists, reads, attaches or overwrites another owner's memories.
 */
export function createMemoryHost(home: string, owner: () => OwnerScope = currentMemoryOwner): MemoryHost {
  const rootOf = () => ownerMemoriesDir(home, owner());
  return {
    create(input) {
      return memoryAwait(async () => {
        const root = rootOf();
        checkId(input.id);
        const description = checkDescription(input.description);
        const dir = memoryDirIn(root, input.id);
        await mkdir(root, { recursive: true });
        try {
          await mkdir(dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new MemoryError("MEMORY_EXISTS");
          throw error;
        }
        const yaml = stringifyYaml(
          { id: input.id, version: 1, description },
          { lineWidth: 0 },
        );
        try {
          await writeFile(path.join(dir, "memory.yaml"), yaml, "utf8");
          await writeFile(path.join(dir, "body.md"), "", "utf8");
        } catch (error) {
          await rm(dir, { recursive: true, force: true });
          throw error;
        }
        return { id: input.id, description, body: "" };
      });
    },

    list() {
      return memoryAwait(async () => {
        const root = rootOf();
        let names: string[];
        try {
          names = await readdir(root);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
        const metas: MemoryListItem[] = [];
        for (const name of names) {
          const inspected = inspectMemoryIn(root, name);
          if (!inspected.ok) continue;
          const cards = await currentCards(memoryDirIn(root, name));
          metas.push({ id: inspected.meta.id, description: inspected.meta.description, cardCount: cards.length });
        }
        metas.sort((a, b) => a.id.localeCompare(b.id));
        return metas;
      });
    },

    read(id) {
      return memoryAwait(async () => {
        const root = rootOf();
        await readMetaAt(root, id);
        try {
          return await readFile(path.join(memoryDirIn(root, id), "body.md"), "utf8");
        } catch {
          throw new MemoryError("MEMORY_UNREADABLE");
        }
      });
    },

    readMeta(id) {
      return readMetaAt(rootOf(), id);
    },

    replace(id, body) {
      return memoryAwait(async () => {
        const root = rootOf();
        await readMetaAt(root, id);
        checkBody(body);
        const dir = memoryDirIn(root, id);
        await commitReplacing(dir, "body.md", COVER_PREVIOUS, body);
      });
    },

    readPreviousCover(id) {
      return memoryAwait(async () => {
        const root = rootOf();
        await readMetaAt(root, id);
        const text = await readKept(path.join(memoryDirIn(root, id), COVER_PREVIOUS));
        if (text === null) throw new MemoryError("MEMORY_NO_PREVIOUS");
        return text;
      });
    },

    addCard(id, key, body) {
      return memoryAwait(async () => {
        const root = rootOf();
        const dir = memoryDirIn(root, id);
        await readMetaAt(root, id);
        const trimmed = checkKey(key);
        checkBody(body);
        const paths = cardPaths(dir, trimmed);
        if (await readCardFile(paths.current)) throw new MemoryError("MEMORY_CARD_EXISTS");
        if ((await currentCards(dir)).length >= MEMORY_CARD_MAX) throw new MemoryError("MEMORY_TOO_MANY_CARDS");
        await commitNew(dir, paths.name, encodeCard(trimmed, body));
      });
    },

    updateCard(id, key, body) {
      return memoryAwait(async () => {
        const root = rootOf();
        const dir = memoryDirIn(root, id);
        await readMetaAt(root, id);
        const trimmed = checkKey(key);
        checkBody(body);
        const paths = cardPaths(dir, trimmed);
        if (!(await readCardFile(paths.current))) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
        await commitReplacing(dir, paths.name, `.${paths.name}.prev`, encodeCard(trimmed, body));
      });
    },

    readCard(id, key) {
      return memoryAwait(async () => {
        const root = rootOf();
        await readMetaAt(root, id);
        const trimmed = checkKey(key);
        const card = await readCardFile(cardPaths(memoryDirIn(root, id), trimmed).current);
        if (!card) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
        return card.body;
      });
    },

    readPreviousCard(id, key) {
      return memoryAwait(async () => {
        const root = rootOf();
        await readMetaAt(root, id);
        const trimmed = checkKey(key);
        const card = await readCardFile(cardPaths(memoryDirIn(root, id), trimmed).previous);
        if (!card) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
        return card.body;
      });
    },

    listCards(id) {
      return memoryAwait(async () => {
        const root = rootOf();
        const dir = memoryDirIn(root, id);
        await readMetaAt(root, id);
        const keys = (await currentCards(dir)).map((card) => card.key);
        keys.sort((a, b) => a.localeCompare(b));
        return keys;
      });
    },

    searchCards(id, query) {
      return memoryAwait(async () => {
        const root = rootOf();
        const dir = memoryDirIn(root, id);
        await readMetaAt(root, id);
        if (typeof query !== "string" || query.length === 0) return [];
        const needle = query.toLowerCase();
        const hits: MemoryCardHit[] = [];
        for (const card of await currentCards(dir)) {
          if (!card.key.toLowerCase().includes(needle) && !card.body.toLowerCase().includes(needle)) continue;
          hits.push({ key: card.key, snippet: snippetFor(card.key, card.body, query) });
        }
        hits.sort((a, b) => a.key.localeCompare(b.key));
        return hits.slice(0, MEMORY_SEARCH_MAX);
      });
    },

    deleteCard(id, key) {
      return memoryAwait(async () => {
        const root = rootOf();
        const dir = memoryDirIn(root, id);
        await readMetaAt(root, id);
        const trimmed = checkKey(key);
        const paths = cardPaths(dir, trimmed);
        if (!(await readCardFile(paths.current))) throw new MemoryError("MEMORY_CARD_NOT_FOUND");
        try {
          await rm(paths.current, { force: true });
          await rm(paths.previous, { force: true });
        } catch {
          throw new MemoryError("MEMORY_UNREADABLE");
        }
      });
    },
  };
}

export function memoryHostFor(env: NodeJS.ProcessEnv = process.env, owner?: () => OwnerScope): MemoryHost {
  return createMemoryHost(memoryHome(env), owner);
}
