import type { OwnerScope } from "../owner/ownerScope.js";
import { HostConfigStoreError, type HostConfigKey, type HostConfigStore } from "./hostConfigStore.js";

export class MemoryHostConfigStore implements HostConfigStore {
  private readonly texts = new Map<string, string>();

  private slot(owner: OwnerScope, key: HostConfigKey): string {
    return JSON.stringify([owner.id, key]);
  }

  async get(owner: OwnerScope, key: HostConfigKey): Promise<string | undefined> {
    return this.texts.get(this.slot(owner, key));
  }

  async put(owner: OwnerScope, key: HostConfigKey, text: string, options: { expected: string | undefined }): Promise<void> {
    const slot = this.slot(owner, key);
    if (this.texts.get(slot) !== options.expected) throw new HostConfigStoreError("HOST_CONFIG_CONFLICT");
    this.texts.set(slot, text);
  }

  async delete(owner: OwnerScope, key: HostConfigKey): Promise<void> {
    this.texts.delete(this.slot(owner, key));
  }
}
