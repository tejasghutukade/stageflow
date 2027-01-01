import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { servingHostOwnerId } from "../owner/context.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import type { DraftKind, DraftRecord, DraftStorePort } from "./draftStore.js";

/** `folder` kinds are `<dir>/<id>/<file>`, the others `<dir>/<id>.json`. */
const LAYOUT: Record<DraftKind, { dir: string[]; file?: string; encodeId?: boolean }> = {
  author_session: { dir: ["agents", "author-sessions"], file: "session.json" },
  workshop_session: { dir: ["workshop", "sessions"], file: "session.json" },
  workshop_build: { dir: ["workshop", "builds"] },
  workshop_autosave: { dir: ["workshop", "autosave"], encodeId: true },
  guide_thread: { dir: ["guide", "threads"], file: "thread.json" },
  preference: { dir: ["preferences"] },
};

export function draftKindDir(storeRoot: string, kind: DraftKind): string {
  return path.join(storeRoot, ...LAYOUT[kind].dir);
}

/** Undefined for an id that would name a file outside the kind's folder. */
export function draftFilePath(storeRoot: string, kind: DraftKind, id: string): string | undefined {
  const layout = LAYOUT[kind];
  const name = layout.encodeId ? Buffer.from(id, "utf8").toString("base64url") : id;
  if (!name || name === "." || name.includes("..") || name.includes("/") || name.includes("\\")) return undefined;
  const dir = draftKindDir(storeRoot, kind);
  return layout.file ? path.join(dir, name, layout.file) : path.join(dir, `${name}.json`);
}

function readRecord(file: string): DraftRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as DraftRecord) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Drafts and chats as files: the Host owner's under `$STAGEFLOW_HOME`, where they have always been, any other
 * owner's under `$STAGEFLOW_HOME/owners/<digest>/`. Without `hostOwner` it is the Host owner of the Host making
 * the call, and the local owner outside a Host.
 */
export function createFileDraftStore(options: { home?: string; hostOwner?: OwnerScope } = {}): DraftStorePort {
  const root = (owner: OwnerScope) => {
    const home = options.home ?? globalStageflowHome();
    const hostOwnerId = options.hostOwner?.id ?? servingHostOwnerId() ?? LOCAL_OWNER.id;
    return owner.id === hostOwnerId ? home : path.join(home, "owners", ownerSecretsDirName(owner));
  };
  return {
    async get(owner, kind, id) {
      const file = draftFilePath(root(owner), kind, id);
      return file && existsSync(file) ? readRecord(file) : undefined;
    },
    async put(owner, kind, id, record) {
      const file = draftFilePath(root(owner), kind, id);
      if (!file) throw new Error(`invalid ${kind} id: ${id}`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    },
    async delete(owner, kind, id) {
      const file = draftFilePath(root(owner), kind, id);
      if (!file || !existsSync(file)) return false;
      rmSync(LAYOUT[kind].file ? path.dirname(file) : file, { recursive: true, force: true });
      return true;
    },
    async list(owner, kind) {
      const dir = draftKindDir(root(owner), kind);
      if (!existsSync(dir)) return [];
      const layout = LAYOUT[kind];
      const records: DraftRecord[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (layout.file ? !entry.isDirectory() : !entry.isFile() || !entry.name.endsWith(".json")) continue;
        const file = layout.file ? path.join(dir, entry.name, layout.file) : path.join(dir, entry.name);
        const record = existsSync(file) ? readRecord(file) : undefined;
        if (record) records.push(record);
      }
      return records;
    },
  };
}
