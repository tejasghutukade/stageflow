import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { UpdateStatus } from "./statusTypes.js";

export type UpdateCacheRecord = {
  schemaVersion: 1;
  expiresAt: string;
  status: UpdateStatus;
};

export function updateCachePath(homeDir: string, fileName: string): string {
  return path.join(homeDir, fileName);
}

export function readUpdateCache(filePath: string, nowMs: number): UpdateStatus | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Partial<UpdateCacheRecord>;
    if (record.schemaVersion !== 1 || !record.status || typeof record.expiresAt !== "string") {
      return null;
    }
    if (Date.parse(record.expiresAt) <= nowMs) return null;
    return record.status;
  } catch {
    return null;
  }
}

export function writeUpdateCache(filePath: string, status: UpdateStatus, expiresAt: string): void {
  const record: UpdateCacheRecord = { schemaVersion: 1, expiresAt, status };
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, "utf8");
  renameSync(tmp, filePath);
}