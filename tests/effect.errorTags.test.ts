import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { runEffect } from "../src/effect/runEffect.js";
import { UntypedFailure } from "../src/effect/errorTag.js";
import { ProviderAuthError } from "../src/agent/providerAuth.js";
import { stagePortFromInstance, StagePortService } from "../src/agent/stagePortEffect.js";
import { CatalogSourceError, catalogPath } from "../src/config/catalogSource.js";
import { catalogSourceFromInstance, CatalogSourceService } from "../src/config/catalogSourceEffect.js";
import { browserRunnerFromInstance, BrowserRunnerService } from "../src/browser/browserRunnerEffect.js";
import { evalEngineFromInstance, EvalEngineService } from "../src/evals/engine/engineEffect.js";
import { EngineError } from "../src/evals/engine/promptfoo/errors.js";
import { triggerSourceFromInstance, TriggerSourceService } from "../src/runtime/triggerSourceEffect.js";
import { telemetrySinkFromInstance, TelemetrySinkService } from "../src/telemetry/sinkEffect.js";
import { A2aApplicationError } from "../src/a2a/contracts.js";
import { A2aManagementError } from "../src/a2a/management.js";
import { a2aAwait } from "../src/a2a/a2aEffect.js";
import { EmailError } from "../src/email/port.js";
import { emailAwait } from "../src/email/emailEffect.js";
import { GitError } from "../src/git/errors.js";
import { gitAwait } from "../src/git/gitEffect.js";
import { FunctionError } from "../src/functions/service.js";
import { functionAwait } from "../src/functions/functionEffect.js";
import { ConsumerAccessError } from "../src/identity/types.js";
import { ConsumerStepUpRequired } from "../src/identity/stepUp.js";
import { identityAwait } from "../src/identity/identityEffect.js";
import { projectAwait } from "../src/project/projectEffect.js";
import { operatorAwait } from "../src/operatorAgent/operatorEffect.js";
import { WorkshopSessionStoreError } from "../src/workshop/sessionStore.js";
import { WorkshopBuildStoreError } from "../src/workshop/buildStore.js";
import { workshopAwait } from "../src/workshop/workshopEffect.js";
import { HostedRuntimeError } from "../src/hosted/errors.js";
import {
  InlinePipelineTooLargeError,
  PipelinePreflightError,
  QueuedRunActivationAborted,
} from "../src/runtime/pipelineRunner.js";
import { HostNotAcceptingError } from "../src/runtime/hostWorkGate.js";
import {
  DuplicateRetryRootError,
  RetryCoordinatorInactiveError,
  RetryRootWaitTimeoutError,
} from "../src/runtime/runRetryCoordinator.js";
import { RunRevisionMissingError } from "../src/runtime/runRevision.js";
import { EnvelopeRefError } from "../src/runtime/resolveEnvelopeRef.js";
import { SecretUnavailableError } from "../src/runtime/stageSecrets.js";
import { CredentialMaterialisationError } from "../src/runtime/credentialMaterialisation.js";
import { PipelineValidationError } from "../src/runtime/pipelineValidationError.js";
import { ChannelError } from "../src/channels/errors.js";
import { AgentError } from "../src/agents/errors.js";
import { HostConfigError } from "../src/config/hostConfig.js";
import { CatalogPathError } from "../src/config/catalogRelativePath.js";
import { EvalsWriteError, FileChangedError } from "../src/config/atomicWrite.js";
import { StageMcpError } from "../src/config/resolveStageMcpServers.js";
import { ArtifactPublishError } from "../src/artifacts/limits.js";
import { ArtifactQueryError } from "../src/artifacts/query.js";
import { ArtifactContentError } from "../src/artifacts/content.js";
import { EvalRunError } from "../src/evals/errors.js";
import { EvalStoreError } from "../src/evals/storeError.js";
import { ClassifierError } from "../src/evals/triage/types.js";
import { SimulatorError } from "../src/evals/runner/simulatorModel.js";
import { DriverScenarioError } from "../src/evals/runner/userDriver.js";
import { EvalApiError } from "../src/evals/read/api.js";
import { SandboxError } from "../src/browser/sandboxOrchestrator.js";
import { PlatformBrowserError } from "../src/browser/platformBrowserHost.js";
import { ProfileCatalogError } from "../src/browser/profileCatalog.js";
import { LoginFlowError } from "../src/browser/profileLoginFlow.js";
import { SessionApiError } from "../src/browser/sessionApiSandboxOrchestrator.js";
import { InvalidProfileKeyError } from "../src/browser/profileStore.js";
import { LiveViewRelayError } from "../src/browser/agentBrowserLiveViewRelay.js";
import { BlockedSiteError } from "../src/browser/sitePolicy.js";
import { MemoryError } from "../src/memory/host.js";
import { RunEventStoreError } from "../src/engine/eventStore.js";
import { ArchiveError } from "../src/archive/build.js";
import { BackupError } from "../src/runstore/backup.js";
import { RestoreError } from "../src/runstore/restore.js";
import { RunSubmissionExistsError } from "../src/runstore/submission.js";
import { BashPreflightError } from "../src/preflight/bash.js";
import { ClaudeRootError } from "../src/preflight/claudeRoot.js";
import { HostLockError } from "../src/server/hostLock.js";
import { BindRefusedError } from "../src/server/controlToken.js";
import { GuideError } from "../src/guide/chat.js";
import { CardsUnavailableError } from "../src/genui/cards.js";
import { ModelAccessError } from "../src/models/modelAccess.js";
import { modelAccessFromInstance, ModelAccessService } from "../src/models/modelAccessEffect.js";
import { runStoreFromInstance, RunStoreService } from "../src/runstore/runStoreEffect.js";
import { StoreOpenError } from "../src/runstore/sqlite/storeOpenError.js";
import { StoreSchemaError } from "../src/runstore/sqlite/storeSchemaError.js";
import { SecretSourceError } from "../src/secrets/secretSource.js";
import { secretSourceFromInstance, SecretSourceService } from "../src/secrets/secretSourceEffect.js";
import { expectTagged } from "./helpers/expectTagged.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

async function rejectsSame(error: Error): Promise<void> {
  await expect(runEffect(Effect.fail(error))).rejects.toBe(error);
}

describe("Z2 run store errors", () => {
  it("StoreOpenError", async () => {
    const error = new StoreOpenError("open failed", "store_integrity_failed", { k: 1 });
    expectTagged({ error, tag: "StoreOpenError", name: "StoreOpenError", message: "open failed", ctor: StoreOpenError });
    expect(error.code).toBe("store_integrity_failed");
    await rejectsSame(error);
  });

  it("StoreSchemaError", async () => {
    const error = new StoreSchemaError("too new", "store_schema_too_new");
    expectTagged({ error, tag: "StoreSchemaError", name: "StoreSchemaError", message: "too new", ctor: StoreSchemaError });
    expect(error.code).toBe("store_schema_too_new");
    await rejectsSame(error);
  });

  async function failWith(thrown: unknown): Promise<unknown> {
    const store = {
      readRunMeta: () => Promise.reject(thrown),
    } as never;
    try {
      await runEffect(
        Effect.gen(function* () {
          const service = yield* RunStoreService;
          return yield* service.readRunMeta(LOCAL_OWNER, "r1");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
    } catch (error) {
      return error;
    }
    throw new Error("expected failure");
  }

  it("the port rejects with the same instance for a store error", async () => {
    const open = new StoreOpenError("x", "tmpdir_unusable");
    expect(await failWith(open)).toBe(open);
    const schema = new StoreSchemaError("y", "store_schema_migration_required");
    expect(await failWith(schema)).toBe(schema);
  });

  it("the port passes a library Error through and wraps a non-Error", async () => {
    const lib = new TypeError("lib");
    expect(await failWith(lib)).toBe(lib);
    const wrapped = (await failWith("plain")) as Error;
    expect(wrapped).toBeInstanceOf(UntypedFailure);
    expect(wrapped.name).toBe("Error");
    expect(wrapped.message).toBe("plain");
  });
});

describe("Z3 catalog and secret source errors", () => {
  it("CatalogSourceError", async () => {
    const error = new CatalogSourceError("CATALOG_NOT_FOUND", "a/b");
    expectTagged({ error, tag: "CatalogSourceError", name: "CatalogSourceError", message: "CATALOG_NOT_FOUND", ctor: CatalogSourceError });
    expect(error.code).toBe("CATALOG_NOT_FOUND");
    expect(error.path).toBe("a/b");
    await rejectsSame(error);
  });

  it("SecretSourceError", async () => {
    const error = new SecretSourceError("SECRET_STORAGE_FAILED");
    expectTagged({ error, tag: "SecretSourceError", name: "SecretSourceError", message: "SECRET_STORAGE_FAILED", ctor: SecretSourceError });
    expect(error.code).toBe("SECRET_STORAGE_FAILED");
    await rejectsSame(error);
  });

  it("the catalog port rejects with the same CatalogSourceError", async () => {
    const error = new CatalogSourceError("CATALOG_NOT_FOUND", "x");
    const source = { readText: () => Promise.reject(error) } as never;
    await expect(
      runEffect(
        Effect.gen(function* () {
          return yield* (yield* CatalogSourceService).readText(catalogPath("x"));
        }).pipe(Effect.provide(catalogSourceFromInstance(source))),
      ),
    ).rejects.toBe(error);
  });

  it("the secret port rejects with the same SecretSourceError", async () => {
    const error = new SecretSourceError("SECRET_INVALID_INPUT");
    const source = { get: () => Promise.reject(error) } as never;
    await expect(
      runEffect(
        Effect.gen(function* () {
          return yield* (yield* SecretSourceService).get(LOCAL_OWNER, "mcp", "n");
        }).pipe(Effect.provide(secretSourceFromInstance(source))),
      ),
    ).rejects.toBe(error);
  });
});

describe("Z4 model access and stage port errors", () => {
  it("ModelAccessError", async () => {
    const error = new ModelAccessError("MODEL_ACCESS_OWNER_UNSUPPORTED");
    expectTagged({ error, tag: "ModelAccessError", name: "ModelAccessError", message: "MODEL_ACCESS_OWNER_UNSUPPORTED", ctor: ModelAccessError });
    expect(error.code).toBe("MODEL_ACCESS_OWNER_UNSUPPORTED");
    await rejectsSame(error);
  });

  it("ProviderAuthError", async () => {
    const error = new ProviderAuthError("denied", 401);
    expectTagged({ error, tag: "ProviderAuthError", name: "ProviderAuthError", message: "denied", ctor: ProviderAuthError });
    expect(error.status).toBe(401);
    await rejectsSame(error);
  });

  it("the model access port keeps instances and maps a non-Error as before", async () => {
    const run = (thrown: unknown) =>
      runEffect(
        Effect.gen(function* () {
          return yield* (yield* ModelAccessService).openModelRuntime({} as never);
        }).pipe(
          Effect.provide(
            modelAccessFromInstance({ openModelRuntime: () => Promise.reject(thrown) }),
          ),
        ),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
    const own = new ModelAccessError("MODEL_ACCESS_OWNER_UNSUPPORTED");
    expect(await run(own)).toBe(own);
    const lib = new RangeError("lib");
    expect(await run(lib)).toBe(lib);
    const mapped = (await run("str")) as ModelAccessError;
    expect(mapped).toBeInstanceOf(ModelAccessError);
    expect(mapped.code).toBe("MODEL_ACCESS_OWNER_UNSUPPORTED");
  });

  it("the stage port keeps instances for close and next", async () => {
    const auth = new ProviderAuthError("denied", 403);
    const handle = {
      close: () => Promise.reject(auth),
      next: () => Promise.reject("odd"),
    } as never;
    const layer = stagePortFromInstance({ openStage: () => handle });
    const outcome = (effect: Effect.Effect<unknown, unknown, StagePortService>) =>
      runEffect(effect.pipe(Effect.provide(layer))).then(
        () => undefined,
        (error: unknown) => error,
      );
    const closed = await outcome(
      Effect.gen(function* () {
        const service = yield* StagePortService;
        return yield* service.close(handle);
      }),
    );
    expect(closed).toBe(auth);
    const next = (await outcome(
      Effect.gen(function* () {
        const service = yield* StagePortService;
        return yield* service.next(handle);
      }),
    )) as Error;
    expect(next).toBeInstanceOf(Error);
    expect(next.name).toBe("Error");
    expect(next.message).toBe("odd");
  });
});

async function settle<R>(effect: Effect.Effect<unknown, unknown, R>, layer: import("effect").Layer.Layer<R>): Promise<unknown> {
  return runEffect(effect.pipe(Effect.provide(layer))).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("Z5 port adapters", () => {
  it("PromptfooEngineError", async () => {
    const error = new EngineError("EVAL_ENGINE_UNAVAILABLE", "gone");
    expectTagged({ error, tag: "PromptfooEngineError", name: "EngineError", message: "gone", ctor: EngineError });
    expect(error.code).toBe("EVAL_ENGINE_UNAVAILABLE");
    await rejectsSame(error);
  });

  it("the engine port keeps an EngineError instance and names a non-Error", async () => {
    const run = (thrown: unknown) =>
      settle(
        Effect.gen(function* () {
          return yield* (yield* EvalEngineService).run({} as never, {} as never, new AbortController().signal);
        }),
        evalEngineFromInstance({ run: () => Promise.reject(thrown) } as never),
      );
    const own = new EngineError("EVAL_ENGINE_ERROR", "x");
    expect(await run(own)).toBe(own);
    const named = (await run(7)) as Error;
    expect(named).toBeInstanceOf(UntypedFailure);
    expect(named.name).toBe("Error");
    expect(named.message).toBe("EVAL_ENGINE_ERROR");
  });

  it("the browser runner port keeps an Error and names a non-Error", async () => {
    const run = (thrown: unknown) =>
      settle(
        Effect.gen(function* () {
          return yield* (yield* BrowserRunnerService).run([], {} as never);
        }),
        browserRunnerFromInstance((() => Promise.reject(thrown)) as never),
      );
    const own = new Error("spawn failed");
    expect(await run(own)).toBe(own);
    const named = (await run(null)) as Error;
    expect(named).toBeInstanceOf(UntypedFailure);
    expect(named.message).toBe("browser runner failed");
  });

  it("the trigger source port keeps an Error and names a non-Error", async () => {
    const start = (thrown: unknown) =>
      settle(
        Effect.gen(function* () {
          return yield* (yield* TriggerSourceService).start(async () => {});
        }),
        triggerSourceFromInstance({ start: () => Promise.reject(thrown), stop: () => Promise.reject(thrown) }),
      );
    const stop = (thrown: unknown) =>
      settle(
        Effect.gen(function* () {
          return yield* (yield* TriggerSourceService).stop();
        }),
        triggerSourceFromInstance({ start: () => Promise.reject(thrown), stop: () => Promise.reject(thrown) }),
      );
    const own = new Error("poll failed");
    expect(await start(own)).toBe(own);
    expect(await stop(own)).toBe(own);
    expect(((await start(undefined)) as Error).message).toBe("trigger source failed");
    expect(((await stop(undefined)) as Error).message).toBe("trigger source failed");
  });

  it("the telemetry sink port keeps an Error and names a non-Error", async () => {
    const send = (thrown: unknown) =>
      settle(
        Effect.gen(function* () {
          return yield* (yield* TelemetrySinkService).send([]);
        }),
        telemetrySinkFromInstance({ send: () => Promise.reject(thrown) } as never),
      );
    const own = new Error("telemetry posthog response not ok");
    expect(await send(own)).toBe(own);
    const named = (await send("x")) as Error;
    expect(named).toBeInstanceOf(UntypedFailure);
    expect(named.name).toBe("Error");
    expect(named.message).toBe("telemetry send failed");
  });
});

describe("Z6 service adapters", () => {
  const awaiters: Array<[string, <A>(run: () => Promise<A>) => Promise<A>]> = [
    ["a2a", a2aAwait],
    ["email", emailAwait],
    ["git", gitAwait],
    ["function", functionAwait],
    ["identity", identityAwait],
    ["project", projectAwait],
    ["operator", operatorAwait],
    ["workshop", workshopAwait],
  ];

  it.each(awaiters)("%s keeps an Error instance and wraps a non-Error", async (_name, run) => {
    const own = new RangeError("kept");
    await expect(run(() => Promise.reject(own))).rejects.toBe(own);
    const wrapped = await run(() => Promise.reject("plain")).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(wrapped).toBeInstanceOf(Error);
    expect(wrapped?.name).toBe("Error");
    expect(wrapped?.message).toBe("plain");
  });

  it("A2aApplicationError", async () => {
    const error = new A2aApplicationError("forbidden", "no", { a: "b" });
    expectTagged({ error, tag: "A2aApplicationError", name: "A2aApplicationError", message: "no", ctor: A2aApplicationError });
    expect(error.category).toBe("forbidden");
    await expect(a2aAwait(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("A2aManagementError", async () => {
    const error = new A2aManagementError("a2a.bad", "bad", 400);
    expectTagged({ error, tag: "A2aManagementError", name: "A2aManagementError", message: "bad", ctor: A2aManagementError });
    expect(error.code).toBe("a2a.bad");
    expect(error.status).toBe(400);
    await expect(a2aAwait(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("EmailError", async () => {
    const error = new EmailError("EMAIL_INVALID_INPUT", true);
    expectTagged({ error, tag: "EmailError", name: "EmailError", message: "EMAIL_INVALID_INPUT", ctor: EmailError });
    expect(error.code).toBe("EMAIL_INVALID_INPUT");
    expect(error.retryable).toBe(true);
    await expect(emailAwait(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("GitError", async () => {
    const error = new GitError("failed", { code: "network", argv: ["fetch"], stderr: "", exitCode: 1 });
    expectTagged({ error, tag: "GitError", name: "GitError", message: "failed", ctor: GitError });
    expect(error.code).toBe("network");
    await expect(gitAwait(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("FunctionError", async () => {
    const error = new FunctionError("function.not_found");
    expectTagged({ error, tag: "FunctionError", name: "FunctionError", message: "function.not_found", ctor: FunctionError });
    expect(error.code).toBe("function.not_found");
    await expect(functionAwait(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("ConsumerAccessError and its subclass", async () => {
    const error = new ConsumerAccessError("identity.conflict");
    expectTagged({ error, tag: "ConsumerAccessError", name: "Error", message: "identity.conflict", ctor: ConsumerAccessError });
    expect(error.code).toBe("identity.conflict");
    await expect(identityAwait(() => Promise.reject(error))).rejects.toBe(error);
    const sub = new ConsumerStepUpRequired("reply");
    expect(sub).toBeInstanceOf(ConsumerAccessError);
    expect((sub as { _tag?: string })._tag).toBe("ConsumerAccessError");
  });

  it("WorkshopSessionStoreError", async () => {
    const error = new WorkshopSessionStoreError("missing", "workshop_session_not_found", "s1");
    expectTagged({ error, tag: "WorkshopSessionStoreError", name: "WorkshopSessionStoreError", message: "missing", ctor: WorkshopSessionStoreError });
    expect(error.code).toBe("workshop_session_not_found");
    expect(error.sessionId).toBe("s1");
    await expect(workshopAwait(() => Promise.reject(error))).rejects.toBe(error);
  });

  it("WorkshopBuildStoreError", async () => {
    const error = new WorkshopBuildStoreError("missing", "workshop_build_not_found", "b1");
    expectTagged({ error, tag: "WorkshopBuildStoreError", name: "WorkshopBuildStoreError", message: "missing", ctor: WorkshopBuildStoreError });
    expect(error.code).toBe("workshop_build_not_found");
    expect(error.buildId).toBe("b1");
    await expect(workshopAwait(() => Promise.reject(error))).rejects.toBe(error);
  });
});

describe("Z7 runtime and hosted errors", () => {
  it("HostedRuntimeError", async () => {
    const error = new HostedRuntimeError("hosted failed", {
      code: "internal",
      externalRunId: "er",
      externalAttemptId: "ea",
      runId: "r",
    });
    expectTagged({ error, tag: "HostedRuntimeError", name: "HostedRuntimeError", message: "hosted failed", ctor: HostedRuntimeError });
    expect(error.code).toBe("internal");
    expect(error.externalRunId).toBe("er");
    await rejectsSame(error);
  });

  it("PipelinePreflightError", async () => {
    const preflight = { checks: [] } as never;
    const error = new PipelinePreflightError("bad_thing", preflight);
    expectTagged({ error, tag: "PipelinePreflightError", name: "PipelinePreflightError", message: "Pipeline preflight failed: bad_thing", ctor: PipelinePreflightError });
    expect(error.code).toBe("bad_thing");
    expect(error.preflight).toBe(preflight);
    await rejectsSame(error);
  });

  it("InlinePipelineTooLargeError", async () => {
    const error = new InlinePipelineTooLargeError(10, 5);
    expectTagged({
      error,
      tag: "InlinePipelineTooLargeError",
      name: "InlinePipelineTooLargeError",
      message: "Inline pipeline body is 10 bytes; max is 5 (inline_pipeline_too_large)",
      ctor: InlinePipelineTooLargeError,
    });
    expect(error.code).toBe("inline_pipeline_too_large");
    await rejectsSame(error);
  });

  it("QueuedRunActivationAborted", async () => {
    const error = new QueuedRunActivationAborted("r1", "cancelled");
    expectTagged({
      error,
      tag: "QueuedRunActivationAborted",
      name: "QueuedRunActivationAborted",
      message: "Queued run r1 could not be activated (status=cancelled)",
      ctor: QueuedRunActivationAborted,
    });
    expect(error.runId).toBe("r1");
    await rejectsSame(error);
  });

  it("HostNotAcceptingError", async () => {
    const error = new HostNotAcceptingError({ code: "host_draining", reason: "draining" } as never);
    expectTagged({ error, tag: "HostNotAcceptingError", name: "HostNotAcceptingError", message: "draining", ctor: HostNotAcceptingError });
    expect(error.status).toBe(503);
    expect(error.code).toBe("host_draining");
    await rejectsSame(error);
  });

  it("DuplicateRetryRootError", async () => {
    const error = new DuplicateRetryRootError("r1", "s1");
    expectTagged({ error, tag: "DuplicateRetryRootError", name: "DuplicateRetryRootError", message: "Retry already in progress for run r1 stage s1", ctor: DuplicateRetryRootError });
    await rejectsSame(error);
  });

  it("RetryCoordinatorInactiveError", async () => {
    const error = new RetryCoordinatorInactiveError("r1");
    expectTagged({ error, tag: "RetryCoordinatorInactiveError", name: "RetryCoordinatorInactiveError", message: "Retry coordinator is not active for run r1", ctor: RetryCoordinatorInactiveError });
    await rejectsSame(error);
  });

  it("RetryRootWaitTimeoutError", async () => {
    const error = new RetryRootWaitTimeoutError("r1", "s1", 2);
    expectTagged({ error, tag: "RetryRootWaitTimeoutError", name: "RetryRootWaitTimeoutError", message: "Retry root wait timed out for run r1 stage s1 attempt 2", ctor: RetryRootWaitTimeoutError });
    await rejectsSame(error);
  });

  it("RunRevisionMissingError", async () => {
    const error = new RunRevisionMissingError("r1", "h1");
    expectTagged({
      error,
      tag: "RunRevisionMissingError",
      name: "RunRevisionMissingError",
      message: "RUN_REVISION_MISSING: run r1 is pinned to catalog revision h1, which is not in the store",
      ctor: RunRevisionMissingError,
    });
    expect(error.code).toBe("RUN_REVISION_MISSING");
    await rejectsSame(error);
  });

  it("EnvelopeRefError", async () => {
    const error = new EnvelopeRefError("missing", 404, "run_not_found" as never);
    expectTagged({ error, tag: "EnvelopeRefError", name: "Error", message: "missing", ctor: EnvelopeRefError });
    expect(error.status).toBe(404);
    await rejectsSame(error);
  });

  it("SecretUnavailableError", async () => {
    const error = new SecretUnavailableError("TOKEN");
    expectTagged({
      error,
      tag: "SecretUnavailableError",
      name: "SecretUnavailableError",
      message: 'secret_unavailable: registered secret "TOKEN" has no value on this Host',
      ctor: SecretUnavailableError,
    });
    expect(error.code).toBe("secret_unavailable");
    await rejectsSame(error);
  });

  it("CredentialMaterialisationError", async () => {
    const error = new CredentialMaterialisationError("nope", "source_missing");
    expectTagged({ error, tag: "CredentialMaterialisationError", name: "CredentialMaterialisationError", message: "nope", ctor: CredentialMaterialisationError });
    expect(error.code).toBe("source_missing");
    await rejectsSame(error);
  });

  it("PipelineValidationError", async () => {
    const result = { ok: false, issues: [] } as never;
    const error = new PipelineValidationError(result);
    expectTagged({ error, tag: "PipelineValidationError", name: "PipelineValidationError", message: "Pipeline validation failed", ctor: PipelineValidationError });
    expect(error.result).toBe(result);
    await rejectsSame(error);
  });
});

describe("Z8 channel, agent, config and artifact errors", () => {
  it("ChannelError keeps message equal to its code", async () => {
    const error = new ChannelError("CHANNEL_TIMEOUT", true, { connectionId: "c1" });
    expectTagged({ error, tag: "ChannelError", name: "ChannelError", message: "CHANNEL_TIMEOUT", ctor: ChannelError });
    expect(error.code).toBe("CHANNEL_TIMEOUT");
    expect(error.retryable).toBe(true);
    expect(error.detail).toEqual({ connectionId: "c1" });
    await rejectsSame(error);
  });

  it("AgentError", async () => {
    const error = new AgentError("agent.not_found");
    expectTagged({ error, tag: "AgentError", name: "AgentError", message: "agent.not_found", ctor: AgentError });
    expect(error.code).toBe("agent.not_found");
    expect(error.httpStatus).toBeGreaterThan(0);
    await rejectsSame(error);
  });

  it("HostConfigError", async () => {
    const error = new HostConfigError("bad key", "config_unknown_key", "k");
    expectTagged({ error, tag: "HostConfigError", name: "HostConfigError", message: "bad key", ctor: HostConfigError });
    expect(error.code).toBe("config_unknown_key");
    expect(error.key).toBe("k");
    await rejectsSame(error);
  });

  it("CatalogPathError", async () => {
    const error = new CatalogPathError("outside", "path_outside_project_root", ["/r"]);
    expectTagged({ error, tag: "CatalogPathError", name: "CatalogPathError", message: "outside", ctor: CatalogPathError });
    expect(error.code).toBe("path_outside_project_root");
    expect(error.registered_roots).toEqual(["/r"]);
    await rejectsSame(error);
  });

  it("EvalsWriteError", async () => {
    const error = new EvalsWriteError("EVAL_EXISTS", "exists");
    expectTagged({ error, tag: "EvalsWriteError", name: "EvalsWriteError", message: "exists", ctor: EvalsWriteError });
    expect(error.code).toBe("EVAL_EXISTS");
    expect(error.findings).toEqual([]);
    await rejectsSame(error);
  });

  it("FileChangedError", async () => {
    const error = new FileChangedError("abc");
    expectTagged({ error, tag: "FileChangedError", name: "FileChangedError", message: "The file changed on disk since it was loaded", ctor: FileChangedError });
    expect(error.code).toBe("FILE_CHANGED");
    expect(error.currentHash).toBe("abc");
    await rejectsSame(error);
  });

  it("StageMcpError", async () => {
    const error = new StageMcpError("unknown", "unknown_server");
    expectTagged({ error, tag: "StageMcpError", name: "StageMcpError", message: "unknown", ctor: StageMcpError });
    expect(error.code).toBe("unknown_server");
    await rejectsSame(error);
  });

  it("ArtifactPublishError", async () => {
    const error = new ArtifactPublishError(400, "bad", "bad publish");
    expectTagged({ error, tag: "ArtifactPublishError", name: "ArtifactPublishError", message: "bad publish", ctor: ArtifactPublishError });
    expect(error.status).toBe(400);
    expect(error.code).toBe("bad");
    await rejectsSame(error);
  });

  it("ArtifactQueryError", async () => {
    const error = new ArtifactQueryError(404, "nf", "not found", ["/r"]);
    expectTagged({ error, tag: "ArtifactQueryError", name: "ArtifactQueryError", message: "not found", ctor: ArtifactQueryError });
    expect(error.status).toBe(404);
    expect(error.projectRoots).toEqual(["/r"]);
    await rejectsSame(error);
  });

  it("ArtifactContentError", async () => {
    const error = new ArtifactContentError(410, "gone", "gone away");
    expectTagged({ error, tag: "ArtifactContentError", name: "ArtifactContentError", message: "gone away", ctor: ArtifactContentError });
    expect(error.status).toBe(410);
    expect(error.code).toBe("gone");
    await rejectsSame(error);
  });
});

describe("Z9 remaining directories", () => {
  const cases: Array<[string, () => Error, new (...args: never[]) => Error, string, string, Record<string, unknown>]> = [
    ["EvalRunError", () => new EvalRunError("EVAL_INVALID" as never, "bad eval"), EvalRunError, "EvalRunError", "bad eval", { code: "EVAL_INVALID" }],
    ["EvalStoreError", () => new EvalStoreError("EVAL_NOT_FOUND" as never, "no eval"), EvalStoreError, "EvalStoreError", "no eval", { code: "EVAL_NOT_FOUND" }],
    ["ClassifierError", () => new ClassifierError("CLASSIFIER_FAILED", "failed"), ClassifierError, "ClassifierError", "failed", { code: "CLASSIFIER_FAILED" }],
    ["SimulatorError", () => new SimulatorError(), SimulatorError, "SimulatorError", "The simulated user model failed to reply.", { code: "EVAL_SIMULATOR_ERROR" }],
    ["DriverScenarioError", () => new DriverScenarioError("odd"), DriverScenarioError, "DriverScenarioError", "odd", { code: "EVAL_INVALID" }],
    ["EvalApiError", () => new EvalApiError(404, "nf", "missing", { a: 1 }), EvalApiError, "EvalApiError", "missing", { status: 404, code: "nf", extra: { a: 1 } }],
    ["SandboxError", () => new SandboxError("transient" as never, "sandbox"), SandboxError, "SandboxError", "sandbox", { errorClass: "transient" }],
    ["PlatformBrowserError", () => new PlatformBrowserError("platform_unreachable", "down"), PlatformBrowserError, "Error", "down", { code: "platform_unreachable" }],
    ["ProfileCatalogError", () => new ProfileCatalogError("pc", "profile_not_found" as never, 404), ProfileCatalogError, "ProfileCatalogError", "pc", { code: "profile_not_found", status: 404 }],
    ["LoginFlowError", () => new LoginFlowError("lf", "login_busy" as never, 409), LoginFlowError, "LoginFlowError", "lf", { code: "login_busy", status: 409 }],
    ["SessionApiError", () => new SessionApiError("auth" as never, "api"), SessionApiError, "SessionApiError", "api", { failure: "auth" }],
    ["InvalidProfileKeyError", () => new InvalidProfileKeyError("key"), InvalidProfileKeyError, "InvalidProfileKeyError", "key", { code: "invalid_profile_key" }],
    ["LiveViewRelayError", () => new LiveViewRelayError("relay_closed" as never, "relay"), LiveViewRelayError, "LiveViewRelayError", "relay", { code: "relay_closed" }],
    ["BlockedSiteError", () => new BlockedSiteError("blocked"), BlockedSiteError, "BlockedSiteError", "blocked", { code: "browser_site_blocked" }],
    ["MemoryError", () => new MemoryError("MEMORY_NOT_FOUND" as never), MemoryError, "MemoryError", "MEMORY_NOT_FOUND", { code: "MEMORY_NOT_FOUND" }],
    ["RunEventStoreError", () => new RunEventStoreError("run_not_found" as never, "r1"), RunEventStoreError, "RunEventStoreError", "run_not_found: run r1", { code: "run_not_found", runId: "r1" }],
    ["ArchiveError", () => new ArchiveError("arch", "archive_invalid" as never, { k: 1 }), ArchiveError, "ArchiveError", "arch", { code: "archive_invalid", detail: { k: 1 } }],
    ["BackupError", () => new BackupError("bk", "backup_failed" as never, { k: 1 }), BackupError, "BackupError", "bk", { code: "backup_failed", detail: { k: 1 } }],
    ["RestoreError", () => new RestoreError("rs", "restore_failed" as never, { k: 1 }), RestoreError, "RestoreError", "rs", { code: "restore_failed", detail: { k: 1 } }],
    ["RunSubmissionExistsError", () => new RunSubmissionExistsError({ key: "k" } as never), RunSubmissionExistsError, "Error", "Run submission already exists", {}],
    ["BashPreflightError", () => new BashPreflightError("no bash"), BashPreflightError, "BashPreflightError", "no bash", { code: "bash_not_found" }],
    ["ClaudeRootError", () => new ClaudeRootError(0), ClaudeRootError, "ClaudeRootError", "Claude backend cannot run as root (euid=0). Use a non-root USER or docker --user.", { code: "claude_as_root", euid: 0 }],
    ["HostLockError", () => new HostLockError("/p", { pid: 7 } as never), HostLockError, "HostLockError", "Another Stageflow Host is using this data directory (pid 7, still starting). Stop it, or set STAGEFLOW_HOME to another directory.", { code: "host_locked", lockPath: "/p" }],
    ["BindRefusedError", () => new BindRefusedError("refused"), BindRefusedError, "BindRefusedError", "refused", { exitCode: 1 }],
    ["GuideError", () => new GuideError("guide_bad", 400), GuideError, "GuideError", "guide_bad", { code: "guide_bad", status: 400 }],
    ["CardsUnavailableError", () => new CardsUnavailableError("cards"), CardsUnavailableError, "CardsUnavailableError", "cards", {}],
  ];

  it.each(cases)("%s", async (tag, make, ctor, name, message, fields) => {
    const error = make();
    expectTagged({ error, tag, name, message, ctor });
    for (const [key, value] of Object.entries(fields)) {
      expect((error as unknown as Record<string, unknown>)[key]).toEqual(value);
    }
    await rejectsSame(error);
  });
});
