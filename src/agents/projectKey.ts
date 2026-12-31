import { createHash } from "node:crypto";
import path from "node:path";

/** The key a project's rows and saved files are kept under. Derived from its absolute root path. */
export function agentProjectKey(projectRoot: string): string {
  return createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
}
