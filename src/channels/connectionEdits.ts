import { isHostConfigConflict } from "../config/hostConfigStore.js";
import { CONNECTIONS_FILE_LIMIT_BYTES } from "./config.js";
import { ChannelError } from "./errors.js";

/** What the edit module needs from the secret store. `ChannelSecretStore` satisfies it. */
export interface SecretWriter {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /** All or none: either every change is stored or the store is left as it was. */
  setMany(changes: Array<{ name: string; value: string | null }>): Promise<void>;
  deleteWithPrefix(prefix: string): Promise<void>;
}

export type ConnectionEdit = {
  /** Secret store name to value. Written before the file so a reference never points at nothing. */
  secrets?: Readonly<Record<string, string>>;
  /** Pure transform of the file text. May name secret prefixes to drop once the edit has committed. */
  rewrite(text: string): { text: string; dropSecretPrefixes?: readonly string[] };
};

export type ConnectionEditsOptions = {
  /** The connections text as saved, or undefined when there is none. */
  read: () => Promise<string | undefined>;
  /** Saves `text` over `expected`, the text `read` answered. */
  write: (text: string, expected: string | undefined) => Promise<void>;
  store: SecretWriter;
  /** Throws if the new text would not load. Runs before anything is written to the file. */
  validate: (text: string) => void;
};

/**
 * One atomic change to connections: secrets and file together. Either both change or neither
 * does. A secret that already existed is restored to its previous value, not deleted, and a
 * failure while writing, validating or saving leaves nothing half-applied. Dropping the secrets
 * of a removed connection happens only after the file has been saved, and a failure there only
 * leaves an orphaned secret behind, never a broken connection.
 */
export class ConnectionEdits {
  constructor(private readonly options: ConnectionEditsOptions) {}

  async apply(edit: ConnectionEdit): Promise<void> {
    const { store } = this.options;
    // An unreadable configuration fails the edit before any secret is written.
    await this.read();
    const previous: Array<{ name: string; value: string | null }> = [];
    let drop: readonly string[] = [];
    try {
      const entries = Object.entries(edit.secrets ?? {});
      for (const [name] of entries) previous.push({ name, value: (await store.get(name)) ?? null });
      if (entries.length > 0) await store.setMany(entries.map(([name, value]) => ({ name, value })));
      const current = await this.read();
      const next = edit.rewrite(current ?? "");
      this.options.validate(next.text);
      await this.write(next.text, current);
      drop = next.dropSecretPrefixes ?? [];
    } catch (error) {
      try {
        if (previous.length > 0) await store.setMany(previous);
      } catch {
        /* restoring is best effort; the original error is the one to report */
      }
      throw error;
    }
    for (const prefix of drop) {
      try {
        await store.deleteWithPrefix(prefix);
      } catch {
        /* an orphaned secret is harmless and is overwritten if the id is reused */
      }
    }
  }

  private async read(): Promise<string | undefined> {
    let text: string | undefined;
    try {
      text = await this.options.read();
    } catch {
      throw new ChannelError("CHANNEL_STORAGE_FAILED");
    }
    if (text !== undefined && Buffer.byteLength(text) > CONNECTIONS_FILE_LIMIT_BYTES) throw new ChannelError("CHANNEL_RESOURCE_LIMIT");
    return text;
  }

  private async write(text: string, expected: string | undefined): Promise<void> {
    if (Buffer.byteLength(text) > CONNECTIONS_FILE_LIMIT_BYTES) throw new ChannelError("CHANNEL_RESOURCE_LIMIT");
    try {
      await this.options.write(text, expected);
    } catch (error) {
      throw new ChannelError(isHostConfigConflict(error) ? "CHANNEL_OPERATION_CONFLICT" : "CHANNEL_STORAGE_FAILED");
    }
  }
}
