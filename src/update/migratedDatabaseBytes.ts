import { existsSync, statSync } from "node:fs";
import path from "node:path";

function tripletBytes(basePath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"] as const) {
    const p = `${basePath}${suffix}`;
    if (!existsSync(p)) continue;
    total += statSync(p).size;
  }
  return total;
}

export function migratedDatabaseBytes(homeDir: string): number {
  let total = tripletBytes(path.join(homeDir, "state.db"));
  total += tripletBytes(path.join(homeDir, "identity", "consumer-identity.db"));
  return total;
}