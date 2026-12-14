import { it as vitestIt, type TestContext } from "vitest";
import { runWithOwner } from "../../src/owner/context.js";
import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";

type Body = (context: TestContext) => unknown;

/**
 * `it` whose body runs as the local owner, as a request to the local Host does. For tests that call request-side
 * code (route handlers, tools, managers) directly.
 */
function localOwnerIt(name: string, body?: Body, timeout?: number) {
  return vitestIt(name, body === undefined ? undefined : (context) => runWithOwner(LOCAL_OWNER, () => body(context)) as Promise<void>, timeout);
}

export const it = Object.assign(localOwnerIt, {
  skip: vitestIt.skip,
  todo: vitestIt.todo,
  only: (name: string, body: Body, timeout?: number) =>
    vitestIt.only(name, (context) => runWithOwner(LOCAL_OWNER, () => body(context)) as Promise<void>, timeout),
});
