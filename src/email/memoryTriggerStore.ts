import type { OwnerScope } from "../owner/ownerScope.js";
import type { EmailEvaluation, EmailTriggerRule, EmailTriggerStorePort, StoredEmailDispatch } from "./triggerStorePort.js";

type OwnerRows = {
  rules: Map<string, string>;
  evaluations: Map<string, string>;
  dispatches: Map<string, string>;
  handled: Set<string>;
};

/** Rows are held as JSON so a caller cannot change a stored value through a reference. */
export class MemoryEmailTriggerStore implements EmailTriggerStorePort {
  private readonly owners = new Map<string, OwnerRows>();

  private rows(owner: OwnerScope): OwnerRows {
    let rows = this.owners.get(owner.id);
    if (!rows) {
      rows = { rules: new Map(), evaluations: new Map(), dispatches: new Map(), handled: new Set() };
      this.owners.set(owner.id, rows);
    }
    return rows;
  }

  async listRules(owner: OwnerScope): Promise<EmailTriggerRule[]> {
    return [...this.rows(owner).rules].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, json]) => JSON.parse(json) as EmailTriggerRule);
  }

  async getRule(owner: OwnerScope, triggerId: string): Promise<EmailTriggerRule | undefined> {
    const json = this.rows(owner).rules.get(triggerId);
    return json === undefined ? undefined : (JSON.parse(json) as EmailTriggerRule);
  }

  async putRule(owner: OwnerScope, rule: EmailTriggerRule): Promise<void> {
    this.rows(owner).rules.set(rule.triggerId, JSON.stringify(rule));
  }

  async deleteRule(owner: OwnerScope, triggerId: string): Promise<void> {
    this.rows(owner).rules.delete(triggerId);
  }

  async hasEvaluation(owner: OwnerScope, eventId: string): Promise<boolean> {
    return this.rows(owner).evaluations.has(eventId);
  }

  async recordEvaluation(owner: OwnerScope, evaluation: EmailEvaluation): Promise<boolean> {
    const rows = this.rows(owner);
    if (rows.evaluations.has(evaluation.eventId)) return false;
    this.add(rows, evaluation.dispatches);
    rows.evaluations.set(evaluation.eventId, evaluation.detectedAt);
    return true;
  }

  async addDispatches(owner: OwnerScope, dispatches: StoredEmailDispatch[]): Promise<void> {
    this.add(this.rows(owner), dispatches);
  }

  async listDispatches(owner: OwnerScope): Promise<StoredEmailDispatch[]> {
    return [...this.rows(owner).dispatches.values()].map(json => JSON.parse(json) as StoredEmailDispatch);
  }

  async getDispatch(owner: OwnerScope, dispatchKey: string): Promise<StoredEmailDispatch | undefined> {
    const json = this.rows(owner).dispatches.get(dispatchKey);
    return json === undefined ? undefined : (JSON.parse(json) as StoredEmailDispatch);
  }

  async saveDispatch(owner: OwnerScope, dispatch: StoredEmailDispatch): Promise<void> {
    this.rows(owner).dispatches.set(dispatch.dispatchKey, JSON.stringify(dispatch));
  }

  async isHandled(owner: OwnerScope, dispatchKey: string): Promise<boolean> {
    return this.rows(owner).handled.has(dispatchKey);
  }

  async retireDispatches(owner: OwnerScope, dispatchKeys: string[]): Promise<void> {
    const rows = this.rows(owner);
    for (const key of dispatchKeys) {
      rows.handled.add(key);
      rows.dispatches.delete(key);
    }
  }

  private add(rows: OwnerRows, dispatches: StoredEmailDispatch[]): void {
    const added = dispatches.map(dispatch => [dispatch.dispatchKey, JSON.stringify(dispatch)] as const);
    for (const [key, json] of added) {
      if (!rows.dispatches.has(key) && !rows.handled.has(key)) rows.dispatches.set(key, json);
    }
  }
}
