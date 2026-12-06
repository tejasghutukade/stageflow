import { Context, Effect, Layer } from "effect";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  SecretSourceError,
  type SecretNamespace,
  type SecretSource,
} from "./secretSource.js";

function asSecretSourceError(cause: unknown): SecretSourceError {
  if (cause instanceof SecretSourceError) return cause;
  return new SecretSourceError("SECRET_STORAGE_FAILED");
}

function fromPromise<A>(run: () => Promise<A>): Effect.Effect<A, SecretSourceError> {
  return Effect.tryPromise({
    try: run,
    catch: asSecretSourceError,
  });
}

export class SecretSourceService extends Context.Service<
  SecretSourceService,
  {
    readonly get: (
      owner: OwnerScope,
      ns: SecretNamespace,
      name: string,
    ) => Effect.Effect<string | undefined, SecretSourceError>;
    readonly has: (
      owner: OwnerScope,
      ns: SecretNamespace,
      name: string,
    ) => Effect.Effect<boolean, SecretSourceError>;
    readonly list: (
      owner: OwnerScope,
      ns: SecretNamespace,
    ) => Effect.Effect<string[], SecretSourceError>;
    readonly set: (
      owner: OwnerScope,
      ns: SecretNamespace,
      name: string,
      value: string,
    ) => Effect.Effect<void, SecretSourceError>;
    readonly delete: (
      owner: OwnerScope,
      ns: SecretNamespace,
      name: string,
    ) => Effect.Effect<void, SecretSourceError>;
    readonly setMany: (
      owner: OwnerScope,
      ns: SecretNamespace,
      changes: Array<{ name: string; value: string | null }>,
    ) => Effect.Effect<void, SecretSourceError>;
  }
>()("stageflow/SecretSource") {}

export const secretSourceFromInstance = (source: SecretSource) =>
  Layer.succeed(SecretSourceService, {
    get: (owner, ns, name) => fromPromise(() => source.get(owner, ns, name)),
    has: (owner, ns, name) => fromPromise(() => source.has(owner, ns, name)),
    list: (owner, ns) => fromPromise(() => source.list(owner, ns)),
    set: (owner, ns, name, value) => fromPromise(() => source.set(owner, ns, name, value)),
    delete: (owner, ns, name) => fromPromise(() => source.delete(owner, ns, name)),
    setMany: (owner, ns, changes) => fromPromise(() => source.setMany(owner, ns, changes)),
  });
