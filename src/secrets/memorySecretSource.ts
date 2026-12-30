import type { OwnerScope } from "../owner/ownerScope.js";
import { assertValidSecret } from "./secretRules.js";
import type { SecretChange, SecretNamespace, SecretSource } from "./secretSource.js";

/** Secrets in memory, for every owner and namespace. They are lost with the process. */
export class MemorySecretSource implements SecretSource {
  private readonly groups = new Map<string, Map<string, string>>();

  private group(owner: OwnerScope, ns: SecretNamespace): Map<string, string> {
    const key = `${ns}\n${owner.id}`;
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, (group = new Map()));
    return group;
  }

  async get(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<string | undefined> {
    return this.group(owner, ns).get(name);
  }

  async has(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<boolean> {
    return this.group(owner, ns).has(name);
  }

  async list(owner: OwnerScope, ns: SecretNamespace): Promise<string[]> {
    return [...this.group(owner, ns).keys()];
  }

  async set(owner: OwnerScope, ns: SecretNamespace, name: string, value: string): Promise<void> {
    await this.setMany(owner, ns, [{ name, value }]);
  }

  async delete(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<void> {
    this.group(owner, ns).delete(name);
  }

  async setMany(owner: OwnerScope, ns: SecretNamespace, changes: SecretChange[]): Promise<void> {
    for (const { name, value } of changes) if (value !== null) assertValidSecret(ns, name, value);
    const group = this.group(owner, ns);
    for (const { name, value } of changes) {
      if (value === null) group.delete(name);
      else group.set(name, value);
    }
  }
}
