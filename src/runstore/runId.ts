import { randomBytes } from "node:crypto";

/** A new run id: the UTC creation time plus six random hex digits, e.g. `2026-12-15T09-30-00-000Z-a1b2c3`. */
export function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}
