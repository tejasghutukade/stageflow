import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { START_PAYLOAD_MAX_BYTES } from "./startPayload.js";
import { isInsideDir } from "../runstore/workspaceLayout.js";
import {
  digestSkillFiles,
  parseRunManifest,
  sha256Digest,
  type RunManifestSkill,
} from "../runstore/runManifest.js";

export const SKILLS_INVALID_NAME = "skills_invalid_name" as const;
export const SKILLS_INVALID_PATH = "skills_invalid_path" as const;
export const SKILLS_MISSING_SKILL_MD = "skills_missing_skill_md" as const;
export const SKILLS_PAYLOAD_TOO_LARGE = "skills_payload_too_large" as const;
export const RUN_SKILLS_UNAVAILABLE = "run_skills_unavailable" as const;

export type SkillsPayloadErrorCode =
  | typeof SKILLS_INVALID_NAME
  | typeof SKILLS_INVALID_PATH
  | typeof SKILLS_MISSING_SKILL_MD
  | typeof SKILLS_PAYLOAD_TOO_LARGE;

/** name → relativePath → utf-8 file contents */
export type SkillsPayload = Record<string, Record<string, string>>;

export type SkillsValidationOk = {
  ok: true;
  skills: SkillsPayload;
  bytes: number;
};

export type SkillsValidationErr = {
  ok: false;
  code: SkillsPayloadErrorCode;
  reason: string;
  bytes?: number;
  maxBytes?: number;
};

export type SkillsValidationResult = SkillsValidationOk | SkillsValidationErr;

export type LoadRunSkillsForRerunResult =
  | { ok: true; skills: SkillsPayload }
  | {
      ok: false;
      code: typeof RUN_SKILLS_UNAVAILABLE;
      reason: string;
    };

const SKILL_MD = "SKILL.md";

export function runSkillsDir(workspaceDir: string): string {
  return path.join(workspaceDir, "skills");
}

export function skillPackDir(workspaceDir: string, skillName: string): string {
  return path.join(runSkillsDir(workspaceDir), skillName);
}

function hasForbiddenNameChars(name: string): boolean {
  return (
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.includes("\u0000")
  );
}

function hasDotDotSegment(rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/");
  return normalized.split("/").some((segment) => segment === "..");
}

export function assertValidSkillName(
  name: string,
): { ok: true } | { ok: false; reason: string } {
  if (typeof name !== "string" || name.length === 0) {
    return { ok: false, reason: "Skill name must be a non-empty string" };
  }
  if (hasForbiddenNameChars(name)) {
    return {
      ok: false,
      reason: `Skill name "${name}" must not contain "/", "\\\\", or NUL`,
    };
  }
  if (path.isAbsolute(name) || hasDotDotSegment(name) || name === "..") {
    return {
      ok: false,
      reason: `Skill name "${name}" must not be absolute or contain ".."`,
    };
  }
  return { ok: true };
}

export function assertValidSkillRelativePath(
  relPath: string,
): { ok: true } | { ok: false; reason: string } {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return { ok: false, reason: "Skill file path must be a non-empty string" };
  }
  if (path.isAbsolute(relPath) || hasDotDotSegment(relPath)) {
    return {
      ok: false,
      reason: `Skill file path "${relPath}" must be relative and must not contain ".."`,
    };
  }
  return { ok: true };
}

export function measureSkillsPayloadBytes(skills: SkillsPayload): number {
  let bytes = 0;
  for (const files of Object.values(skills)) {
    for (const content of Object.values(files)) {
      bytes += Buffer.byteLength(content, "utf8");
    }
  }
  return bytes;
}

export function validateSkillsPayload(
  skills: unknown,
  options?: { pipelineBytes?: number; maxBytes?: number },
): SkillsValidationResult {
  if (skills === undefined || skills === null) {
    return { ok: true, skills: {}, bytes: 0 };
  }
  if (typeof skills !== "object" || Array.isArray(skills)) {
    return {
      ok: false,
      code: SKILLS_INVALID_NAME,
      reason: "skills must be a map of name → { relativePath: contents }",
    };
  }

  const maxBytes = options?.maxBytes ?? START_PAYLOAD_MAX_BYTES;
  const pipelineBytes = options?.pipelineBytes ?? 0;
  const out: SkillsPayload = {};

  for (const [name, files] of Object.entries(skills as Record<string, unknown>)) {
    const nameCheck = assertValidSkillName(name);
    if (!nameCheck.ok) {
      return { ok: false, code: SKILLS_INVALID_NAME, reason: nameCheck.reason };
    }
    if (files === null || typeof files !== "object" || Array.isArray(files)) {
      return {
        ok: false,
        code: SKILLS_MISSING_SKILL_MD,
        reason: `Skill "${name}" must map to a files object including ${SKILL_MD}`,
      };
    }
    const fileMap: Record<string, string> = {};
    let hasSkillMd = false;
    for (const [relPath, content] of Object.entries(
      files as Record<string, unknown>,
    )) {
      const pathCheck = assertValidSkillRelativePath(relPath);
      if (!pathCheck.ok) {
        return {
          ok: false,
          code: SKILLS_INVALID_PATH,
          reason: pathCheck.reason,
        };
      }
      if (typeof content !== "string") {
        return {
          ok: false,
          code: SKILLS_INVALID_PATH,
          reason: `Skill "${name}" file "${relPath}" content must be a UTF-8 string`,
        };
      }
      if (relPath === SKILL_MD || relPath.replace(/\\/g, "/") === SKILL_MD) {
        hasSkillMd = true;
      }
      fileMap[relPath] = content;
    }
    if (!hasSkillMd) {
      return {
        ok: false,
        code: SKILLS_MISSING_SKILL_MD,
        reason: `Skill "${name}" requires ${SKILL_MD}`,
      };
    }
    out[name] = fileMap;
  }

  const bytes = measureSkillsPayloadBytes(out);
  if (pipelineBytes + bytes > maxBytes) {
    return {
      ok: false,
      code: SKILLS_PAYLOAD_TOO_LARGE,
      reason: `Start payload (pipeline + skills) is ${pipelineBytes + bytes} bytes; max is ${maxBytes}`,
      bytes: pipelineBytes + bytes,
      maxBytes,
    };
  }
  return { ok: true, skills: out, bytes };
}

/**
 * Stages can write to the run workspace, so the host only reads a regular file that sits
 * where it was materialized: no symlink anywhere between the workspace and the file.
 */
async function readRunSkillFile(
  workspaceReal: string,
  relFromWorkspace: string,
  maxBytes: number,
): Promise<string> {
  const expected = path.join(workspaceReal, relFromWorkspace);
  if ((await realpath(expected)) !== expected) {
    throw new Error("is a symlink or sits behind one");
  }
  const info = await lstat(expected);
  if (!info.isFile()) throw new Error("is not a regular file");
  if (info.size > maxBytes) throw new Error("is larger than the start payload limit");
  return readFile(expected, "utf8");
}

async function listPackFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = path.join(prefix, entry.name);
    if (entry.isDirectory()) out.push(...(await listPackFiles(dir, rel)));
    else out.push(rel);
  }
  return out;
}

async function loadRunSkill(
  workspaceReal: string,
  skill: RunManifestSkill,
  maxBytes: number,
): Promise<Record<string, string>> {
  const nameCheck = assertValidSkillName(skill.name);
  if (!nameCheck.ok || skill.name === ".") {
    throw new Error("has an invalid name");
  }
  const packRel = path.join("skills", skill.name);
  const packDir = path.join(workspaceReal, packRel);
  let remaining = maxBytes;
  const read = async (rel: string): Promise<string> => {
    const pathCheck = assertValidSkillRelativePath(rel);
    if (!pathCheck.ok || !isInsideDir(path.resolve(packDir, rel), packDir)) {
      throw new Error(`file "${rel}" escapes the skill pack directory`);
    }
    try {
      const content = await readRunSkillFile(
        workspaceReal,
        path.join(packRel, rel),
        remaining,
      );
      remaining -= Buffer.byteLength(content, "utf8");
      return content;
    } catch (err) {
      const why =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "is missing"
          : (err as Error).message;
      throw new Error(`file "${rel}" ${why}`);
    }
  };

  const skillMd = await read(SKILL_MD);
  // Runs from before run entries were preserved had theirs rewritten, once a stage used
  // the skill, to SKILL.md and its plain digest. The pack on disk is the only file list left.
  const rewritten = skill.digest === sha256Digest(skillMd);
  const rels = rewritten ? await listPackFiles(packDir) : skill.files;
  const files: Record<string, string> = { [SKILL_MD]: skillMd };
  for (const rel of rels) {
    if (rel !== SKILL_MD) files[rel] = await read(rel);
  }
  if (!rewritten && digestSkillFiles(files).digest !== skill.digest) {
    throw new Error("changed after the run started");
  }
  return files;
}

/** Read back the skills that were sent with a run, as listed in its manifest. */
export async function loadRunSkillsPayloadForRerun(
  workspaceDir: string,
  runManifest: unknown,
): Promise<LoadRunSkillsForRerunResult> {
  const manifest = parseRunManifest(runManifest);
  const runSkills = manifest?.skills.filter((s) => s.origin === "run") ?? [];
  const out: SkillsPayload = {};
  for (const skill of runSkills) {
    try {
      out[skill.name] = await loadRunSkill(
        await realpath(workspaceDir),
        skill,
        START_PAYLOAD_MAX_BYTES,
      );
    } catch (err) {
      return {
        ok: false,
        code: RUN_SKILLS_UNAVAILABLE,
        reason: `Cannot start a new run: skill "${skill.name}" sent with the source run cannot be copied (${(err as Error).message})`,
      };
    }
  }
  return { ok: true, skills: out };
}

export async function materializeRunSkills(
  workspaceDir: string,
  skills: SkillsPayload,
): Promise<void> {
  if (Object.keys(skills).length === 0) return;

  const skillsRoot = runSkillsDir(workspaceDir);
  await mkdir(skillsRoot, { recursive: true });
  const skillsRootReal = await realpath(skillsRoot);

  for (const [name, files] of Object.entries(skills)) {
    const nameCheck = assertValidSkillName(name);
    if (!nameCheck.ok) {
      throw new Error(nameCheck.reason);
    }
    const destDir = skillPackDir(workspaceDir, name);
    await mkdir(destDir, { recursive: true });
    const destDirResolved = path.resolve(destDir);
    if (!isInsideDir(destDirResolved, path.resolve(skillsRoot))) {
      throw new Error(
        `Skill "${name}" destination escapes run skills directory`,
      );
    }
    const destDirReal = await realpath(destDir);
    if (!isInsideDir(destDirReal, skillsRootReal)) {
      throw new Error(
        `Skill "${name}" destination realpath escapes run skills directory`,
      );
    }

    for (const [relPath, content] of Object.entries(files)) {
      const pathCheck = assertValidSkillRelativePath(relPath);
      if (!pathCheck.ok) {
        throw new Error(pathCheck.reason);
      }
      const dest = path.resolve(destDir, relPath);
      if (!isInsideDir(dest, destDirResolved)) {
        throw new Error(
          `Skill "${name}" file "${relPath}" escapes skill pack directory`,
        );
      }
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, content, "utf8");
      const fileReal = await realpath(dest);
      if (!isInsideDir(fileReal, destDirReal)) {
        throw new Error(
          `Skill "${name}" file "${relPath}" realpath escapes skill pack directory`,
        );
      }
    }
  }
}
