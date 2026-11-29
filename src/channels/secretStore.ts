import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import { bindSyncSecrets, STORE_NAME_PATTERN, type SecretChange, type SyncSecrets } from "../secrets/fileSecretSource.js";
import { SecretSourceError, type SecretNamespace, type SecretSource } from "../secrets/secretSource.js";
import { ChannelError, type ChannelErrorCode } from "./errors.js";

export { STORE_NAME_PATTERN };

/** Read side used when resolving `store:NAME` references. */
export interface SecretReader {
  get(name: string): string | undefined;
}

const ERROR_CODES: Record<SecretSourceError["code"], ChannelErrorCode> = {
  SECRET_INVALID_INPUT: "CHANNEL_INVALID_INPUT",
  SECRET_STORAGE_FAILED: "CHANNEL_STORAGE_FAILED",
  SECRET_RESOURCE_LIMIT: "CHANNEL_RESOURCE_LIMIT",
  SECRET_OWNER_UNSUPPORTED: "CHANNEL_STORAGE_FAILED",
};

function mapped<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof SecretSourceError) throw new ChannelError(ERROR_CODES[error.code]);
    throw error;
  }
}

/**
 * Synchronous adapter over a `SecretSource` namespace for one owner (`channels` unless told
 * otherwise). Secrets entered through the console live in the credential root next to provider
 * auth, so they have the same trust level as that file: anything running as the same user can
 * read it. Values are never logged or returned by the API. Source errors become `ChannelError`.
 */
export class ChannelSecretStore implements SecretReader {
  private readonly secrets: SyncSecrets;

  constructor(source: SecretSource, owner: OwnerScope = LOCAL_OWNER, namespace: SecretNamespace = "channels") {
    this.secrets = mapped(() => bindSyncSecrets(source, owner, namespace));
  }

  get(name: string): string | undefined {
    return mapped(() => this.secrets.get(name));
  }

  has(name: string): boolean {
    return mapped(() => this.secrets.has(name));
  }

  list(): string[] {
    return mapped(() => this.secrets.list());
  }

  set(name: string, value: string): void {
    mapped(() => this.secrets.set(name, value));
  }

  delete(name: string): void {
    mapped(() => this.secrets.delete(name));
  }

  setMany(changes: SecretChange[]): void {
    mapped(() => this.secrets.setMany(changes));
  }

  deleteWithPrefix(prefix: string): void {
    mapped(() => this.secrets.deleteWithPrefix(prefix));
  }
}
