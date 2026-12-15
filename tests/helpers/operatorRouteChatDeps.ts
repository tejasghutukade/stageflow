import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import { createAgentAuthorChat } from "../../src/agents/authorChat.js";
import { createGuideChat } from "../../src/guide/chat.js";
import { ModelCatalog } from "../../src/models/catalog.js";
import type { ModelAccess } from "../../src/models/modelAccess.js";
import { createWorkshopPinCoordinator } from "../../src/workshop/workshopPin.js";

const routeTestModelAccess: ModelAccess = {
  openModelRuntime: async () => undefined,
};

export function operatorRouteChatDeps(cwd = process.cwd()) {
  return {
    hostOwner: LOCAL_OWNER,
    modelAccess: routeTestModelAccess,
    modelCatalog: new ModelCatalog({
      owner: LOCAL_OWNER,
      cwd,
      modelAccess: routeTestModelAccess,
    }),
    agentAuthorChat: createAgentAuthorChat(),
    guideChat: createGuideChat(),
    workshopPin: createWorkshopPinCoordinator(),
  };
}