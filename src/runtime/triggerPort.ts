import { listCatalogTriggerMatches, type CatalogTriggerMatch } from "../config/triggerCatalog.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";
import type { TaskFile } from "../types/task.js";

export type TriggerFireEvent = {
  triggerId: string;
  project_root?: string;
  task?: TaskFile;
  /** Whose trigger it is: the owner of its project root. The fire runs as this owner. */
  owner?: OwnerScope;
};

/** True when a source's owner owns `projectRoot`, so the triggers there are its to fire. */
export type OwnsTriggerRoot = (projectRoot: string) => Promise<boolean>;

/**
 * The catalog triggers a source of `owner` watches: those in `owner`'s source roots, less any root `ownsRoot`
 * says is not `owner`'s (another owner's, or a shared catalog several owners registered).
 */
export async function ownedTriggerMatches(options: {
  store: RunStore;
  owner: OwnerScope;
  bootCwd: string;
  ownsRoot: OwnsTriggerRoot | undefined;
}): Promise<CatalogTriggerMatch[]> {
  const matches = await listCatalogTriggerMatches({
    store: options.store,
    owner: options.owner,
    bootCwd: options.bootCwd,
    sourceRootsOnly: true,
  });
  const ownsRoot = options.ownsRoot;
  if (ownsRoot === undefined) return matches;
  const owned = new Map<string, boolean>();
  const kept: CatalogTriggerMatch[] = [];
  for (const match of matches) {
    let mine = owned.get(match.project_root);
    if (mine === undefined) owned.set(match.project_root, (mine = await ownsRoot(match.project_root)));
    if (mine) kept.push(match);
  }
  return kept;
}

/**
 * Long-running sources that decide "fire trigger X now". ScheduleSource,
 * GithubPollSource, and EmailSource implement this. Webhook deliveries are
 * request-driven: acceptWebhook shares TriggerFireEvent's optional task, and
 * the HTTP route fires; a webhook is not a start/stop loop.
 */
export interface TriggerSourcePort {
  start(onFire: (event: TriggerFireEvent) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}
