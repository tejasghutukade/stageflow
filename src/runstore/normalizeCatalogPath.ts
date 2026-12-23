import { realpathSync } from "node:fs";
import path from "node:path";

export function normalizeCatalogPath(raw: string): string {
  return path.resolve(raw);
}

export function normalizeProjectRoot(raw: string): string {
  const resolved = path.resolve(raw);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Which of one owner's stored registrations `removeProject(absPath)` removes: the one stored under exactly that path,
 * else every one whose folder now resolves to the same place (a root listed by its real path, a folder replaced by a
 * symlink). Never a registration stored under another path when one matches exactly.
 */
export function registrationsToRemove(stored: readonly string[], absPath: string): string[] {
  const exact = path.resolve(absPath);
  if (stored.includes(exact)) return [exact];
  const target = normalizeProjectRoot(absPath);
  return stored.filter((root) => normalizeProjectRoot(root) === target);
}
