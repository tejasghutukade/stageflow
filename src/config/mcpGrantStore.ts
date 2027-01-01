import type { OwnerScope } from "../owner/ownerScope.js";

export type McpGrantStoreErrorCode = "MCP_GRANT_CONFLICT" | "MCP_GRANT_STORAGE_FAILED";

/** The only error a store needs to throw. The message is the code: a driver's text could name a URL or a value. */
export class McpGrantStoreError extends Error {
  constructor(readonly code: McpGrantStoreErrorCode) {
    super(code);
    this.name = "McpGrantStoreError";
  }
}

export function isMcpGrantConflict(error: unknown): boolean {
  return error instanceof McpGrantStoreError && error.code === "MCP_GRANT_CONFLICT";
}

/**
 * MCP sign-ins: one opaque text per owner and server name, holding that server's grant and any pending sign-in. The
 * Host encrypts the text before writing it, so a store sees no token, client secret or server address.
 */
export interface McpGrantStore {
  /** The saved text, or undefined when there is none. */
  get(owner: OwnerScope, server: string): Promise<string | undefined>;
  /**
   * Saves `text`. `expected` is the text the caller last read (undefined: there was none); when the stored text is no
   * longer that, this throws `McpGrantStoreError("MCP_GRANT_CONFLICT")` and changes nothing. The comparison and the
   * write are one atomic step: it is what makes a pending sign-in single-use and a token refresh one at a time.
   */
  put(owner: OwnerScope, server: string, text: string, options: { expected: string | undefined }): Promise<void>;
  /** Removes the text. Removing what is not there is not an error. */
  delete(owner: OwnerScope, server: string): Promise<void>;
}
