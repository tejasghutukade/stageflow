import { McpGrantStoreError, type McpGrantStore } from "./mcpGrantStore.js";

let injected: McpGrantStore | undefined;
/** `injected`, with every failure reduced to a `McpGrantStoreError`. */
let guarded: McpGrantStore | undefined;
/** Hosts holding the current choice: `injected`, or the files when that is undefined. */
let holders = 0;

export const MCP_GRANT_STORE_CONFLICT =
  "another Host in this process keeps its MCP sign-ins in a different grant store; close it first";

/**
 * Claims where this process keeps MCP sign-ins for one Host: `store`, or the files when undefined.
 * Returns the release, which is safe to call more than once.
 */
export function claimMcpGrantStore(store: McpGrantStore | undefined): () => void {
  if (holders > 0 && injected !== store) throw new Error(MCP_GRANT_STORE_CONFLICT);
  if (holders === 0) {
    injected = store;
    guarded = store && guard(store);
  }
  holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders === 0) injected = guarded = undefined;
  };
}

/** The injected store, or undefined when sign-ins are the adapter's files. */
export function mcpGrantStore(): McpGrantStore | undefined {
  return guarded;
}

function guard(store: McpGrantStore): McpGrantStore {
  const coded = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw new McpGrantStoreError(error instanceof McpGrantStoreError ? error.code : "MCP_GRANT_STORAGE_FAILED");
    }
  };
  return {
    get: (owner, server) => coded(() => store.get(owner, server)),
    put: (owner, server, text, options) => coded(() => store.put(owner, server, text, options)),
    delete: (owner, server) => coded(() => store.delete(owner, server)),
  };
}
