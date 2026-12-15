import { ModelCatalog } from "../models/catalog.js";
import { LOCAL_OWNER } from "../owner/ownerScope.js";
import { ensureWorkspaceCatalog } from "../project/workspaceCatalog.js";
import { createStarterInstalls } from "../project/starters.js";
import { globalStageflowHome } from "../project/globalHome.js";

export type ProvisionStartersResult = {
  installed: boolean;
  files: string[];
  workspacePath: string;
};

export async function provisionStartersFromCli(cwd: string): Promise<ProvisionStartersResult> {
  const home = globalStageflowHome();
  ensureWorkspaceCatalog(home);
  const workspacePath = ensureWorkspaceCatalog(home).path;
  const catalog = new ModelCatalog({ cwd, owner: LOCAL_OWNER });
  const result = await createStarterInstalls().whenConnected({
    cwd,
    workspacePath,
    catalog,
    refresh: true,
  });
  return { ...result, workspacePath };
}