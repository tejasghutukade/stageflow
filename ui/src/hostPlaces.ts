import { useEffect, useSyncExternalStore } from "react";
import { api } from "./api/client";
import type { CatalogRootsResult } from "./api/types";
import { capabilityAvailable, useHostInfo } from "./hostInfo";

/** True when the Host has one project, so there is no project to choose or name. False until the Host answers. */
let oneProject = false;
let loading = false;
let pinned = false;
const listeners = new Set<() => void>();

function publish(next: boolean): void {
  if (next === oneProject) return;
  oneProject = next;
  for (const listener of listeners) listener();
}

function load(): void {
  if (loading || pinned) return;
  loading = true;
  void Promise.resolve()
    .then(() => api<CatalogRootsResult>("/api/catalog/roots"))
    .then((result) => {
      if (!pinned) publish(result.roots.filter((root) => root.available !== false).length === 1);
    })
    .catch(() => undefined)
    .finally(() => {
      loading = false;
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Asked again on each mount, since a project can be registered while the console is open. */
export function useOneProject(): boolean {
  useEffect(load, []);
  return useSyncExternalStore(subscribe, () => oneProject, () => oneProject);
}

/** False when the Host picks folders and file names itself: the console then asks for none and shows none. */
export function useFileChoice(): boolean {
  return capabilityAvailable(useHostInfo(), "file_choice");
}

/** What a file holds, by name, for a console that shows no file paths. */
export function itemName(path: string): string {
  return (path.split("/").pop() ?? path).replace(/(\.(pipeline|task|agent|function|trigger|eval|dataset))?\.(ya?ml|jsonl|js)$/, "");
}

export function setOneProjectForTests(value: boolean | null): void {
  pinned = value !== null;
  publish(value ?? false);
}
