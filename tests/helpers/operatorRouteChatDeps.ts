import { createAgentAuthorChat } from "../../src/agents/authorChat.js";
import { createGuideChat } from "../../src/guide/chat.js";
import { ModelCatalog } from "../../src/models/catalog.js";
import { createWorkshopPinCoordinator } from "../../src/workshop/workshopPin.js";

export function operatorRouteChatDeps(cwd = process.cwd()) {
  return {
    modelCatalog: new ModelCatalog({ cwd }),
    agentAuthorChat: createAgentAuthorChat(),
    guideChat: createGuideChat(),
    workshopPin: createWorkshopPinCoordinator(),
  };
}