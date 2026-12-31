import { createFileHostConfigStore, type FileHostConfigStoreOptions } from "./fileHostConfigStore.js";
import { HostConfigStoreError, type HostConfigStore } from "./hostConfigStore.js";

let injected: HostConfigStore | undefined;
/** `injected`, with every failure reduced to a `HostConfigStoreError`. */
let guarded: HostConfigStore | undefined;
/** Hosts holding the current choice: `injected`, or the files when that is undefined. */
let holders = 0;

export const HOST_CONFIG_STORE_CONFLICT =
  "another Host in this process keeps its configuration in a different config store; close it first";

/**
 * Claims where this process keeps Host configuration for one Host: `store`, or the files when undefined.
 * Returns the release, which is safe to call more than once.
 */
export function claimHostConfigStore(store: HostConfigStore | undefined): () => void {
  if (holders > 0 && injected !== store) throw new Error(HOST_CONFIG_STORE_CONFLICT);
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

/** Whether configuration lives in an injected store rather than the files. */
export function hostConfigStoreInjected(): boolean {
  return injected !== undefined;
}

/** The injected store, else the files as seen from `files.cwd`. */
export function hostConfigStore(files: FileHostConfigStoreOptions): HostConfigStore {
  return guarded ?? createFileHostConfigStore(files);
}

function guard(store: HostConfigStore): HostConfigStore {
  const coded = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw new HostConfigStoreError(error instanceof HostConfigStoreError ? error.code : "HOST_CONFIG_STORAGE_FAILED");
    }
  };
  return {
    get: (owner, key) => coded(() => store.get(owner, key)),
    put: (owner, key, text, options) => coded(() => store.put(owner, key, text, options)),
    delete: (owner, key) => coded(() => store.delete(owner, key)),
  };
}
