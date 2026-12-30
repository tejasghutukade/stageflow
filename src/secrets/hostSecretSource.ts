import { globalCredentialRoot, globalStageflowHome } from "../project/globalHome.js";
import { createFileSecretSource } from "./fileSecretSource.js";
import { SecretSourceError, type SecretSource } from "./secretSource.js";

let injected: SecretSource | undefined;
/** `injected`, with every failure reduced to a `SecretSourceError`. */
let guarded: SecretSource | undefined;
/** Hosts holding the current choice: `injected`, or the credential files when that is undefined. */
let holders = 0;

export const SECRET_SOURCE_CONFLICT =
  "another Host in this process keeps its secrets in a different secret source; close it first";

/**
 * Claims where this process keeps secrets for one Host: `source`, or the credential files when undefined.
 * Hosts in one process must agree: a claim that differs from a held one throws `SECRET_SOURCE_CONFLICT`.
 * Returns the release, which is safe to call more than once; the choice is dropped when the last holder releases.
 */
export function claimSecretSource(source: SecretSource | undefined): () => void {
  if (holders > 0 && injected !== source) throw new Error(SECRET_SOURCE_CONFLICT);
  if (holders === 0) {
    injected = source;
    guarded = source && guardSecretSource(source);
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

/** Whether secrets live in an injected source rather than the credential files. */
export function secretSourceInjected(): boolean {
  return injected !== undefined;
}

/** The source every secret is read from and written to: the injected one, else the credential files. */
export function hostSecretSource(home: string = globalStageflowHome()): SecretSource {
  return guarded ?? createFileSecretSource({ credentialRoot: globalCredentialRoot(), home });
}

/** A driver's own error may name a URL or a value, so only its code gets past here. */
function guardSecretSource(source: SecretSource): SecretSource {
  const coded = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw new SecretSourceError(error instanceof SecretSourceError ? error.code : "SECRET_STORAGE_FAILED");
    }
  };
  return {
    get: (owner, ns, name) => coded(() => source.get(owner, ns, name)),
    has: (owner, ns, name) => coded(() => source.has(owner, ns, name)),
    list: (owner, ns) => coded(() => source.list(owner, ns)),
    set: (owner, ns, name, value) => coded(() => source.set(owner, ns, name, value)),
    delete: (owner, ns, name) => coded(() => source.delete(owner, ns, name)),
    setMany: (owner, ns, changes) => coded(() => source.setMany(owner, ns, changes)),
  };
}
