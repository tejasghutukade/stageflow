import type { OwnerScope } from "../owner/ownerScope.js";
import { STORE_NAME_PATTERN, type SecretChange } from "../secrets/fileSecretSource.js";
import { SecretSourceError, type SecretNamespace, type SecretSource } from "../secrets/secretSource.js";
import { ChannelError, type ChannelErrorCode } from "./errors.js";

export { STORE_NAME_PATTERN };

/** Read side used when resolving `store:NAME` references. */
export interface SecretReader {
  get(name: string): Promise<string | undefined>;
}

const ERROR_CODES: Record<SecretSourceError["code"], ChannelErrorCode> = {
  SECRET_INVALID_INPUT: "CHANNEL_INVALID_INPUT",
  SECRET_STORAGE_FAILED: "CHANNEL_STORAGE_FAILED",
  SECRET_RESOURCE_LIMIT: "CHANNEL_RESOURCE_LIMIT",
  SECRET_OWNER_UNSUPPORTED: "CHANNEL_STORAGE_FAILED",
};

async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SecretSourceError) throw new ChannelError(ERROR_CODES[error.code]);
    throw error;
  }
}

/**
 * Adapter over a `SecretSource` namespace for one owner (`channels` unless told otherwise).
 * Secrets entered through the console live in the credential root next to provider auth, so they
 * have the same trust level as that file: anything running as the same user can read it. Values
 * are read from the source on every call, never cached, logged or returned by the API. Source
 * errors become `ChannelError`.
 */
export class ChannelSecretStore implements SecretReader {
  private readonly owner: () => OwnerScope;

  /**
   * `owner` is the owner whose secrets these are, or a function naming it on each call (for example the request's
   * owner), so one store serves every owner of a Host without reading another owner's secrets.
   */
  constructor(
    private readonly source: SecretSource,
    owner: OwnerScope | (() => OwnerScope),
    private readonly namespace: SecretNamespace = "channels",
  ) {
    this.owner = typeof owner === "function" ? owner : () => owner;
  }

  get(name: string): Promise<string | undefined> {
    return mapped(() => this.source.get(this.owner(), this.namespace, name));
  }

  has(name: string): Promise<boolean> {
    return mapped(() => this.source.has(this.owner(), this.namespace, name));
  }

  list(): Promise<string[]> {
    return mapped(() => this.source.list(this.owner(), this.namespace));
  }

  set(name: string, value: string): Promise<void> {
    return mapped(() => this.source.set(this.owner(), this.namespace, name, value));
  }

  delete(name: string): Promise<void> {
    return mapped(() => this.source.delete(this.owner(), this.namespace, name));
  }

  setMany(changes: SecretChange[]): Promise<void> {
    return mapped(() => this.source.setMany(this.owner(), this.namespace, changes));
  }

  async deleteWithPrefix(prefix: string): Promise<void> {
    const owner = this.owner();
    await mapped(async () => {
      const names = (await this.source.list(owner, this.namespace)).filter((name) => name.startsWith(prefix));
      if (names.length > 0) await this.source.setMany(owner, this.namespace, names.map((name) => ({ name, value: null })));
    });
  }
}
