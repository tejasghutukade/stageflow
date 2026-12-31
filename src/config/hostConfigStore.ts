import type { OwnerScope } from "../owner/ownerScope.js";

/** `email-accounts:<project key>` is one project's email accounts; the project key is derived from its root path. */
export type HostConfigKey = "connections" | "a2a" | "mcp" | `email-accounts:${string}`;

export type HostConfigStoreErrorCode = "HOST_CONFIG_CONFLICT" | "HOST_CONFIG_STORAGE_FAILED";

/** The only error a store needs to throw. The message is the code: a driver's text could name a URL or a value. */
export class HostConfigStoreError extends Error {
  constructor(readonly code: HostConfigStoreErrorCode) {
    super(code);
    this.name = "HostConfigStoreError";
  }
}

export function isHostConfigConflict(error: unknown): boolean {
  return error instanceof HostConfigStoreError && error.code === "HOST_CONFIG_CONFLICT";
}

/**
 * The Host's editable configuration, one text per owner and key: what `connections.yaml`, `a2a.yaml`, the console's
 * `mcp/.mcp.json` and a project's `email-accounts.json` hold. Secrets are named in these texts and kept elsewhere.
 */
export interface HostConfigStore {
  /** The saved text, or undefined when there is none. */
  get(owner: OwnerScope, key: HostConfigKey): Promise<string | undefined>;
  /**
   * Saves `text`. `expected` is the text the caller last read (undefined: there was none); when the stored text is no
   * longer that, this throws `HostConfigStoreError("HOST_CONFIG_CONFLICT")` and changes nothing. The comparison and
   * the write are one atomic step.
   */
  put(owner: OwnerScope, key: HostConfigKey, text: string, options: { expected: string | undefined }): Promise<void>;
  /** Removes the text. Removing what is not there is not an error. */
  delete(owner: OwnerScope, key: HostConfigKey): Promise<void>;
}
