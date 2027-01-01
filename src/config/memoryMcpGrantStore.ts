import type { OwnerScope } from "../owner/ownerScope.js";
import { McpGrantStoreError, type McpGrantStore } from "./mcpGrantStore.js";

export class MemoryMcpGrantStore implements McpGrantStore {
  private readonly texts = new Map<string, string>();

  private slot(owner: OwnerScope, server: string): string {
    return JSON.stringify([owner.id, server]);
  }

  async get(owner: OwnerScope, server: string): Promise<string | undefined> {
    return this.texts.get(this.slot(owner, server));
  }

  async put(owner: OwnerScope, server: string, text: string, options: { expected: string | undefined }): Promise<void> {
    const slot = this.slot(owner, server);
    if (this.texts.get(slot) !== options.expected) throw new McpGrantStoreError("MCP_GRANT_CONFLICT");
    this.texts.set(slot, text);
  }

  async delete(owner: OwnerScope, server: string): Promise<void> {
    this.texts.delete(this.slot(owner, server));
  }
}
