import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UPDATE_SKIP_FILE } from "./constants.js";

export type UpdateSkipRecord = {
  schemaVersion: 1;
  skippedVersion: string;
};

export function updateSkipPath(homeDir: string, fileName: string = UPDATE_SKIP_FILE): string {
  return path.join(homeDir, fileName);
}

export function readSkippedVersion(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Partial<UpdateSkipRecord>;
    if (record.schemaVersion !== 1 || typeof record.skippedVersion !== "string") return null;
    if (!record.skippedVersion.trim()) return null;
    return record.skippedVersion;
  } catch {
    return null;
  }
}

export function writeSkippedVersion(filePath: string, version: string): void {
  const record: UpdateSkipRecord = { schemaVersion: 1, skippedVersion: version };
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export function clearSkippedVersion(filePath: string): void {
  if (!existsSync(filePath)) return;
  try {
    unlinkSync(filePath);
  } catch {
    // ignore
  }
}