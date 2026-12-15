import { it as vitestIt } from "vitest";
import { runWithOwner } from "../../src/owner/context.js";
import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyBody = (...args: any[]) => unknown;
type Register = (name: string, body?: AnyBody, timeout?: number) => unknown;

function asLocalOwner<B extends AnyBody | undefined>(body: B): B {
  if (body === undefined) return body;
  return ((...args: unknown[]) => runWithOwner(LOCAL_OWNER, () => body(...args))) as B;
}

function wrapRegister(register: Register): Register {
  return (name, body, timeout) => register(name, asLocalOwner(body), timeout);
}

/**
 * `it` whose body runs as the local owner, as a request to the local Host does. For tests that call request-side
 * code (route handlers, tools, managers) directly.
 */
export const it = Object.assign(wrapRegister(vitestIt as unknown as Register), {
  skip: vitestIt.skip,
  todo: vitestIt.todo,
  only: wrapRegister(vitestIt.only as unknown as Register),
  fails: wrapRegister(vitestIt.fails as unknown as Register),
  concurrent: wrapRegister(vitestIt.concurrent as unknown as Register),
  skipIf: (condition: unknown) => wrapRegister(vitestIt.skipIf(condition) as unknown as Register),
  runIf: (condition: unknown) => wrapRegister(vitestIt.runIf(condition) as unknown as Register),
  each:
    (...cases: unknown[]) =>
    (name: string, body: AnyBody, timeout?: number) =>
      (vitestIt.each as unknown as (...c: unknown[]) => Register)(...cases)(name, asLocalOwner(body), timeout),
});
