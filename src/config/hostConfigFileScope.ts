import path from "node:path";
import { callerMay } from "../owner/access.js";

/**
 * A project's `connections.yaml` and `a2a.yaml` configure the Host, so writing one through the catalog needs
 * `manage`, as the connections and A2A routes do. Names are compared without case: some filesystems ignore it.
 */
const WRITE_NEEDS_MANAGE: ReadonlySet<string> = new Set(["connections.yaml", "a2a.yaml"]);

export function callerMayWriteCatalogPath(filePath: string): boolean {
  return !WRITE_NEEDS_MANAGE.has(path.basename(filePath).toLowerCase()) || callerMay("manage");
}

/** Connection settings are also not readable without `manage`. */
export function callerMayReadCatalogPath(filePath: string): boolean {
  return path.basename(filePath).toLowerCase() !== "connections.yaml" || callerMay("manage");
}

export const HOST_CONFIG_FILE_REFUSAL = "This file configures the Host and needs the manage scope";
