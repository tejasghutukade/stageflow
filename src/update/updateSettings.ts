import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export function readUpdateCheckEnabledFromFile(filePath: string): boolean | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const value = (raw as Record<string, unknown>).updateCheckEnabled;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writeUpdateCheckEnabled(filePath: string, enabled: boolean): void {
  let record: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        record = { ...(raw as Record<string, unknown>) };
      }
    } catch {
      record = {};
    }
  }
  record.updateCheckEnabled = enabled;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}