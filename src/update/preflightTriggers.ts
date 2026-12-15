import { listCatalogTriggerMatches, readTriggerStoreRecord } from "../config/triggerCatalog.js";
import type { RunStore } from "../runstore/port.js";
import { computeNextRunAt } from "../runtime/scheduleSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export async function countScheduledTriggersDueWithin(
  store: RunStore,
  owner: OwnerScope,
  cwd: string,
  now: Date,
  windowMs: number,
): Promise<number> {
  const deadline = now.getTime() + windowMs;
  const catalogTriggers = await listCatalogTriggerMatches({
    store,
    owner,
    bootCwd: cwd,
    sourceRootsOnly: true,
  });
  let count = 0;
  for (const match of catalogTriggers) {
    const definition = match.definition;
    if (definition.kind !== "schedule" || !definition.enabled || !definition.schedule) {
      continue;
    }
    let nextFromNow: Date | null;
    try {
      nextFromNow = computeNextRunAt(definition.schedule, now);
    } catch {
      continue;
    }
  const record = await readTriggerStoreRecord(store, owner, match.project_root, definition.id);
  const candidates: Date[] = [];
  if (record?.next_run_at) candidates.push(new Date(record.next_run_at));
  if (nextFromNow) candidates.push(nextFromNow);
    for (const dueAt of candidates) {
      const t = dueAt.getTime();
      if (t >= now.getTime() && t <= deadline) {
        count += 1;
        break;
      }
    }
  }
  return count;
}