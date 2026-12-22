import {
  createDraftPackage,
  overwriteDraftPackage,
  type CreateDraftPackageInput,
  type DraftPackageWriteResult,
  type DraftWriteOptions,
} from "./draftPackage.js";
import { ensureCatalogScanRoot } from "./ensureCatalogScanRoot.js";
import type { CatalogRootKind } from "./resolveCatalogRoots.js";

export type PublishDraftPackageMode = "create" | "overwrite" | "auto";

export type PublishDraftPackageOptions = DraftWriteOptions & {
  catalogRootKind?: CatalogRootKind;
};

export type PublishDraftPackageResult = {
  write: DraftPackageWriteResult;
  catalogChanged: boolean;
};

export async function publishDraftPackage(
  projectRoot: string,
  input: CreateDraftPackageInput,
  mode: PublishDraftPackageMode,
  options: PublishDraftPackageOptions = {},
): Promise<PublishDraftPackageResult> {
  const writeOptions: DraftWriteOptions = options.memories ? { memories: options.memories } : {};
  let write: DraftPackageWriteResult;
  if (mode === "create") {
    write = await createDraftPackage(projectRoot, input, writeOptions);
  } else if (mode === "overwrite") {
    write = await overwriteDraftPackage(projectRoot, input, writeOptions);
  } else {
    const created = await createDraftPackage(projectRoot, input, writeOptions);
    if (created.ok || created.status !== 409) {
      write = created;
    } else {
      write = await overwriteDraftPackage(projectRoot, input, writeOptions);
    }
  }

  if (!write.ok) {
    return { write, catalogChanged: false };
  }

  if (options.catalogRootKind === "workspace") {
    return { write, catalogChanged: false };
  }

  const catalogChanged = await ensureCatalogScanRoot(
    projectRoot,
    input.directory,
  );
  return { write, catalogChanged };
}
