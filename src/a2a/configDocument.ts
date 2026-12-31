import path from "node:path";
import { createFileHostConfigStore } from "../config/fileHostConfigStore.js";
import { hostConfigStore, hostConfigStoreInjected } from "../config/hostConfigSelection.js";
import type { HostConfigStore } from "../config/hostConfigStore.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";

/** One owner's A2A configuration text, wherever the Host keeps it. */
export type A2aConfigDocument = {
  /** The file the configuration is in now; undefined when there is none, or it is not kept in a file. */
  file(): string | undefined;
  /** What a publication's relative `project_root` is resolved against. */
  baseDir(): string;
  read(): Promise<string | undefined>;
  /** Saves over `expected`, the text `read` answered; fails with a conflict when it changed. */
  write(text: string, expected: string | undefined): Promise<void>;
  remove(): Promise<void>;
};

function document(store: () => HostConfigStore, owner: OwnerScope, file: () => string | undefined, root: string): A2aConfigDocument {
  return {
    file,
    baseDir: () => {
      const current = file();
      return current === undefined ? root : path.dirname(current);
    },
    read: () => store().get(owner, "a2a"),
    write: (text, expected) => store().put(owner, "a2a", text, { expected }),
    remove: () => store().delete(owner, "a2a"),
  };
}

/** `owner`'s document in the Host's config store. `file` names it on a Host that keeps files. */
export function a2aConfigDocument(options: {
  owner: OwnerScope;
  /** The Host owner: its document on a file Host is the project's or the home's `a2a.yaml`. */
  hostOwner: OwnerScope;
  /** The Host's project directory. */
  rootDir: string;
  /** The Stageflow home, when it is not the environment's. */
  home?: string;
  file: () => string | undefined;
}): A2aConfigDocument {
  const files = { cwd: options.rootDir, hostOwner: options.hostOwner, ...(options.home !== undefined ? { home: options.home } : {}) };
  return document(
    () => hostConfigStore(files),
    options.owner,
    () => (hostConfigStoreInjected() ? undefined : options.file()),
    options.rootDir,
  );
}

/** A named configuration file, read and written as it is. */
export function a2aFileDocument(file: string): A2aConfigDocument {
  const owner = ownerScope("a2a-file");
  const absolute = path.resolve(file);
  const store = createFileHostConfigStore({ cwd: path.dirname(absolute), env: { STAGEFLOW_A2A_CONFIG: absolute }, hostOwner: owner });
  return document(() => store, owner, () => absolute, path.dirname(absolute));
}
