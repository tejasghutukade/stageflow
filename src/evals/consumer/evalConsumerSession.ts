import { ConsumerAuthorization } from "../../identity/authorization.js";
import { MemoryIdentityStore } from "../../identity/memoryStore.js";
import { createScopeAuthorizationEngine } from "../../identity/scope.js";
import { memoryIdentityAccess } from "../../identity/store.js";
import { ownerScope } from "../../owner/ownerScope.js";
import type { ConsumerAuthorization as ConsumerAuthorizationType } from "../../identity/authorization.js";
import { evalFixturePrincipal, EVAL_CONSUMER_WORKSPACE, type EvalFixturePrincipal } from "./fixtureCatalog.js";
import { createEvalFixtureAdapter, type EvalFixtureAdapterOptions } from "./fixtureAdapter.js";

export type EvalConsumerHandle = {
  auth: ConsumerAuthorizationType;
  consumerSessionId: string;
  principal: EvalFixturePrincipal;
  close: () => void;
};

export async function createEvalConsumerSession(input: {
  principalId: string;
  agentId: string;
  conversationSessionId: string;
  adapterOptions?: EvalFixtureAdapterOptions;
}): Promise<EvalConsumerHandle> {
  const principal = evalFixturePrincipal(input.principalId);
  if (!principal) throw new Error(`eval principal ${input.principalId} is not in the fixture catalog`);
  const store = new MemoryIdentityStore();
  const access = memoryIdentityAccess(store, EVAL_CONSUMER_WORKSPACE, ownerScope("eval-fixture"));
  const auth = new ConsumerAuthorization(
    access,
    createScopeAuthorizationEngine(),
    createEvalFixtureAdapter(input.adapterOptions),
    "eval_fixture_v1",
  );
  await access.port.registerService(access.owner, access.workspaceId, `eval-${input.principalId}`, principal.accountId, {
    ...principal.permission,
    agents: [input.agentId],
  });
  const live = await access.port.openServiceAuthority(access.owner, access.workspaceId, input.agentId);
  await auth.bind(input.conversationSessionId, live.sessionId, input.agentId, live.principal.revision);
  return {
    auth,
    consumerSessionId: live.sessionId,
    principal,
    close: () => { void store.close(); },
  };
}