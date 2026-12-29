/**
 * Frozen skill packs. A run keeps the exact bytes of each skill it uses, so a retry or
 * resume reads what the run started with. The bytes live in the run workspace (removed
 * with the run) and the run manifest records their hash, so a changed snapshot is refused.
 * Files that hold credentials are never stored: they are read from the current skill.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { NamedSecret } from "../logging/redact.js";
import { shouldRegisterValue } from "../logging/redact.js";
import { isInsideDir } from "../runstore/workspaceLayout.js";
import { assertValidSkillName, assertValidSkillRelativePath } from "./runSkills.js";

const SKILL_MD = "SKILL.md";
export const SKILL_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
export const SKILL_SNAPSHOT_MAX_FILES = 500;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

const SECRET_FILE_NAME =
  /^(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pypirc|(credentials|secrets?)(\.(json|ya?ml|toml|ini|env|txt))?)$/i;

const SECRET_CONTENT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}/,
  /\bgh[pours]_[A-Za-z0-9_]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  // Documentation placeholders ("Bearer YOUR_TOKEN") carry no digit and stay frozen.
  /\bBearer\s+(?=[A-Za-z0-9\-._~+/]*\d)[A-Za-z0-9\-._~+/]{16,}/i,
  /\b[A-Za-z_]*KEY[A-Za-z_]*\s*[:=]\s*['"]?(?=[A-Za-z0-9+/_-]*\d)[A-Za-z0-9+/_-]{16,}/i,
];

export type SkillPack = {
  files: Record<string, { data: string; exec?: true }>;
};

export type PackedSkill = {
  /** Hash of the stored files. */
  digest: string;
  /** Hash of every file, stored or not. Matches `digestSkillFiles` for a text pack. */
  fullDigest: string;
  files: string[];
  /** Credential files left out of the snapshot. */
  omitted: string[];
  pack?: SkillPack;
  /** Why the skill could not be stored. A retry then needs it unchanged on disk. */
  unfrozen?: string;
};

function holdsSecret(rel: string, data: Buffer, namedSecrets: readonly NamedSecret[]): boolean {
  if (SECRET_FILE_NAME.test(path.basename(rel))) return true;
  const text = data.toString("utf8");
  if (namedSecrets.some((s) => shouldRegisterValue(s.value) && text.includes(s.value))) return true;
  return SECRET_CONTENT.some((pattern) => pattern.test(text));
}

type Found = { rel: string; full: string; size: number; exec: boolean };

/** A skill is a folder around SKILL.md, or a single markdown file. */
async function listSkillFiles(skillFilePath: string): Promise<{ found: Found[]; unfrozen?: string }> {
  if (path.basename(skillFilePath) !== SKILL_MD) {
    const info = await stat(skillFilePath);
    return { found: [{ rel: SKILL_MD, full: skillFilePath, size: info.size, exec: false }] };
  }
  const base = path.dirname(skillFilePath);
  const baseReal = await realpath(base);
  const found: Found[] = [];
  const visited = new Set<string>();
  let unfrozen: string | undefined;
  async function walk(dir: string, prefix: string): Promise<void> {
    const real = await realpath(dir);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (found.length > SKILL_SNAPSHOT_MAX_FILES) return;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = await realpath(full);
        } catch {
          continue;
        }
        if (!isInsideDir(target, baseReal)) {
          unfrozen = `"${rel}" links outside the skill folder`;
          continue;
        }
      }
      const info = await stat(full);
      if (info.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) await walk(full, rel);
      } else if (info.isFile()) {
        found.push({ rel, full, size: info.size, exec: (info.mode & 0o111) !== 0 });
      }
    }
  }
  await walk(base, "");
  return { found, ...(unfrozen !== undefined ? { unfrozen } : {}) };
}

export async function packSkill(
  skillFilePath: string,
  namedSecrets: readonly NamedSecret[],
): Promise<PackedSkill> {
  const listed = await listSkillFiles(skillFilePath);
  const found = listed.found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const total = found.reduce((sum, file) => sum + file.size, 0);
  const tooBig = total > SKILL_SNAPSHOT_MAX_BYTES || found.length > SKILL_SNAPSHOT_MAX_FILES;
  const unfrozen = tooBig
    ? `it is larger than ${SKILL_SNAPSHOT_MAX_BYTES} bytes or ${SKILL_SNAPSHOT_MAX_FILES} files`
    : listed.unfrozen;
  const stored = createHash("sha256");
  const full = createHash("sha256");
  const pack: SkillPack = { files: {} };
  const files: string[] = [];
  const omitted: string[] = [];
  for (const file of found) {
    // An oversized pack is compared by size alone rather than read into memory.
    const data = tooBig ? Buffer.from(String(file.size)) : await readFile(file.full);
    full.update(file.rel).update("\0").update(data).update("\0");
    if (!tooBig && holdsSecret(file.rel, data, namedSecrets)) {
      omitted.push(file.rel);
      continue;
    }
    stored.update(file.rel).update("\0").update(data).update("\0");
    files.push(file.rel);
    pack.files[file.rel] = { data: data.toString("base64"), ...(file.exec ? { exec: true as const } : {}) };
  }
  return {
    digest: `sha256:${stored.digest("hex")}`,
    fullDigest: `sha256:${full.digest("hex")}`,
    files,
    omitted,
    ...(unfrozen !== undefined ? { unfrozen } : { pack }),
  };
}

function snapshotPath(workspaceDir: string, hash: string): string {
  return path.join(workspaceDir, "skill-snapshots", `${hash}.json`);
}

export async function saveSkillSnapshot(workspaceDir: string, pack: SkillPack): Promise<string> {
  const text = JSON.stringify(pack);
  const hash = createHash("sha256").update(text).digest("hex");
  const dest = snapshotPath(workspaceDir, hash);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, dest);
  return hash;
}

/** Undefined when the snapshot is gone or no longer matches its hash. */
export async function loadSkillSnapshot(workspaceDir: string, hash: string): Promise<SkillPack | undefined> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
  let text: string;
  try {
    text = await readFile(snapshotPath(workspaceDir, hash), "utf8");
  } catch {
    return undefined;
  }
  if (createHash("sha256").update(text).digest("hex") !== hash) return undefined;
  return JSON.parse(text) as SkillPack;
}

/**
 * Write a snapshot for one stage attempt and return its SKILL.md path. Omitted credential
 * files are copied from `currentSkillFile`, the skill as it is installed now.
 */
export async function materializeSkillSnapshot(input: {
  workspaceDir: string;
  scope: string;
  name: string;
  pack: SkillPack;
  omitted: readonly string[];
  currentSkillFile?: string;
}): Promise<string> {
  const nameCheck = assertValidSkillName(input.name);
  if (!nameCheck.ok) throw new Error(nameCheck.reason);
  const dest = path.join(input.workspaceDir, "frozen-skills", input.scope, input.name);
  // Stages can write to the workspace: start clean so a planted link is never written through.
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  if (!isInsideDir(await realpath(dest), await realpath(input.workspaceDir))) {
    throw new Error(`Skill "${input.name}" destination escapes the run workspace`);
  }
  const write = async (rel: string, data: Buffer, exec: boolean): Promise<void> => {
    const check = assertValidSkillRelativePath(rel);
    const target = path.resolve(dest, rel);
    if (!check.ok || !isInsideDir(target, path.resolve(dest))) {
      throw new Error(`Skill "${input.name}" file "${rel}" escapes the skill pack directory`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
    if (exec) await chmod(target, 0o755);
  };
  for (const [rel, file] of Object.entries(input.pack.files)) {
    await write(rel, Buffer.from(file.data, "base64"), file.exec === true);
  }
  for (const rel of input.omitted) {
    let data: Buffer | undefined;
    if (input.currentSkillFile !== undefined) {
      const source = rel === SKILL_MD
        ? input.currentSkillFile
        : path.join(path.dirname(input.currentSkillFile), rel);
      data = await readFile(source).catch(() => undefined);
    }
    if (data !== undefined) await write(rel, data, false);
    else if (rel === SKILL_MD) {
      throw new Error(
        `Skill "${input.name}" keeps a secret in ${SKILL_MD}, so it was not stored, and it is no longer installed`,
      );
    }
  }
  return path.join(dest, SKILL_MD);
}
