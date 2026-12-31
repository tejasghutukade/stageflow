import { a2aFileDocument, type A2aConfigDocument } from "./configDocument.js";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage as HttpIncomingMessage, ServerResponse } from "node:http";
import {
  AgentCard,
  Role,
  TaskState,
  type Artifact,
  type Message,
  type Part,
  type Task,
} from "@a2a-js/sdk";
import { JsonRpcTransportHandler, ServerCallContext, validateVersion, type A2ARequestHandler } from "@a2a-js/sdk/server";
import {
  A2AError,
  RequestMalformedError,
  TaskNotCancelableError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import type { SecretReader } from "../channels/secretStore.js";
import type { RunStore } from "../runstore/port.js";
import type { RunManager } from "../runtime/runManager.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { A2aApplicationError } from "./contracts.js";
import { scrubA2aPaths } from "./errorText.js";
import { isA2aConfigTurnedOff, parsePublicationRegistry, type PublicationRegistry } from "./registry.js";
import { createA2aInvocations, type A2aInvocations, type PublicTask } from "./service.js";
import type { OwnerResolver } from "../owner/resolve.js";
import type { A2aStorage } from "./storage.js";

export const A2A_BODY_LIMIT = 1024 * 1024;

/** Single source of truth for the two sub-routes so the URL builders below and the router in `createA2aHost` can never drift apart. */
const CONTRACT_ROUTE_PREFIX = "/a2a/contracts/";
const ARTIFACT_ROUTE_PREFIX = "/a2a/artifacts/";
function contractUrl(publicUrl: string, publicationId: string): string {
  return publicUrl + CONTRACT_ROUTE_PREFIX + publicationId;
}
function artifactUrl(publicUrl: string, taskId: string, artifactId: string): string {
  return publicUrl + ARTIFACT_ROUTE_PREFIX + taskId + "/" + artifactId;
}

export function publicationCard(registry: PublicationRegistry, caller: string): AgentCard {
  return AgentCard.fromJSON({
    name: "Stageflow",
    description: "Invoke published Stageflow pipelines as A2A capabilities.",
    version: PACKAGE_VERSION,
    supportedInterfaces: [{ url: registry.publicUrl + "/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: true },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "bearer" } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: registry.list(caller).map((publication) => ({
      id: publication.id,
      name: publication.name,
      description: publication.description + " Contract: " + contractUrl(registry.publicUrl, publication.id),
      tags: ["pipeline"],
      inputModes: ["application/json"],
      outputModes: ["application/json"],
    })),
  });
}

function mapState(state: PublicTask["state"]): TaskState {
  switch (state) {
    case "submitted":
      return TaskState.TASK_STATE_SUBMITTED;
    case "working":
      return TaskState.TASK_STATE_WORKING;
    case "input-required":
      return TaskState.TASK_STATE_INPUT_REQUIRED;
    case "completed":
      return TaskState.TASK_STATE_COMPLETED;
    case "failed":
      return TaskState.TASK_STATE_FAILED;
    case "canceled":
      return TaskState.TASK_STATE_CANCELED;
  }
}

function dataPart(value: unknown): Part {
  return { content: { $case: "data", value }, metadata: undefined, filename: "", mediaType: "application/json" };
}

function urlPart(url: string, filename: string, mediaType: string): Part {
  return { content: { $case: "url", value: url }, metadata: undefined, filename, mediaType };
}

function statusMessage(taskId: string, contextId: string, parts: Part[]): Message {
  return {
    messageId: "status-" + taskId + "-" + Date.now().toString(36),
    contextId,
    taskId,
    role: Role.ROLE_AGENT,
    parts,
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

function toWireTask(publicUrl: string, task: PublicTask): Task {
  const parts: Part[] = [];
  if (task.state === "input-required" && task.questions) {
    parts.push(dataPart({ questions: task.questions }));
  }
  const artifacts: Artifact[] = [];
  if (task.result) {
    if (task.result.payload !== undefined) {
      artifacts.push({
        artifactId: "result",
        name: "result",
        description: task.result.summary,
        parts: [dataPart(task.result.payload)],
        metadata: undefined,
        extensions: [],
      });
    }
    for (const file of task.result.artifacts) {
      artifacts.push({
        artifactId: file.id,
        name: file.name,
        description: "",
        parts: [urlPart(artifactUrl(publicUrl, task.id, file.id), file.name, file.mediaType ?? "application/octet-stream")],
        metadata: undefined,
        extensions: [],
      });
    }
  }
  return {
    id: task.id,
    contextId: task.contextId,
    status: {
      state: mapState(task.state),
      message: parts.length > 0 ? statusMessage(task.id, task.contextId, parts) : undefined,
      timestamp: task.updatedAt,
    },
    artifacts,
    history: [],
    // Only ever set for a "standalone" (ADR-0001 run_stage) task — see PublicTask.runId.
    // This is how a caller learns the run id it needs to chain into its next
    // run_stage call via envelope_ref (ADR-0002); invoke's published-capability
    // tasks keep the run id opaque, unchanged from before this field existed.
    metadata: task.runId ? { runId: task.runId } : undefined,
  };
}

function mapApplicationError(err: unknown): never {
  if (err instanceof A2aApplicationError) {
    if (err.category === "not-found") {
      throw new TaskNotFoundError({ message: err.message });
    }
    if (err.category === "busy" || err.category === "export-failed") {
      throw new A2AError({ message: err.message, metadata: { category: err.category } });
    }
    throw new RequestMalformedError({ message: err.message, metadata: { category: err.category } });
  }
  throw err;
}

function realHandler(card: AgentCard, invocations: A2aInvocations, publicUrl: string, registry: PublicationRegistry): A2ARequestHandler {
  const unsupportedStream = async function* (): AsyncGenerator<never> {
    throw new UnsupportedOperationError("Streaming is not enabled");
  };
  const pushUnsupported = async (): Promise<never> => {
    throw new UnsupportedOperationError("Push notifications are not enabled");
  };
  return {
    getAgentCard: async () => card,
    getAuthenticatedExtendedAgentCard: async () => card,
    async sendMessage(params, context) {
      if (!params.message) throw new RequestMalformedError({ message: "A message is required" });
      try {
        const task = await invocations.send(
          { id: context.user!.userName, allow_run_stage: registry.allowsRunStage(context.user!.userName) },
          params.message,
        );
        return toWireTask(publicUrl, task);
      } catch (err) {
        return mapApplicationError(err);
      }
    },
    async getTask(params, context) {
      try {
        const task = await invocations.get({ id: context.user!.userName }, params.id);
        return toWireTask(publicUrl, task);
      } catch (err) {
        return mapApplicationError(err);
      }
    },
    async listTasks(params, context) {
      try {
        const tasks = await invocations.list({ id: context.user!.userName }, params.contextId || undefined);
        const size = params.pageSize && params.pageSize > 0 ? Math.min(params.pageSize, 100) : 50;
        const limited = tasks.slice(0, size);
        return { tasks: limited.map((task) => toWireTask(publicUrl, task)), nextPageToken: "", pageSize: limited.length, totalSize: tasks.length };
      } catch (err) {
        return mapApplicationError(err);
      }
    },
    async cancelTask(params, context) {
      try {
        await invocations.get({ id: context.user!.userName }, params.id);
      } catch (err) {
        return mapApplicationError(err);
      }
      throw new TaskNotCancelableError({ message: "Active pipeline cancellation is not available yet" });
    },
    sendMessageStream: unsupportedStream,
    resubscribe: unsupportedStream,
    createTaskPushNotificationConfig: pushUnsupported,
    getTaskPushNotificationConfig: pushUnsupported,
    listTaskPushNotificationConfigs: pushUnsupported,
    deleteTaskPushNotificationConfig: pushUnsupported,
  };
}

function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "Vary": "Authorization" });
  res.end(JSON.stringify(value));
}

async function readBody(req: HttpIncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > A2A_BODY_LIMIT) throw new Error("body_too_large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type A2aRuntime = {
  manager: RunManager;
  runStore: RunStore;
  rootDir: string;
  /** A2A rows and artifact content. Default: `runStore.a2a` with content under `rootDir`'s `a2a-artifacts`. */
  a2aStore?: A2aStorage;
  /** Resolves the owner of an A2A call (`surface: "a2a"`, `callerId` is the caller id). */
  ownerResolver: OwnerResolver;
};

const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export type A2aReloadResult =
  | { ok: true }
  | { ok: false; error: { code: string; message: string } };

export type A2aHost = {
  status: {
    state: "disabled" | "enabled" | "configuration_error";
    configPath?: string;
    error?: { code: string; message: string };
    publicUrl?: string;
    agentCardUrl?: string;
    callers?: number;
    publications?: number;
    lastReload?: { ok: boolean; at: string; error?: { code: string; message: string } };
  };
  handle(req: HttpIncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
  /**
   * Loads the configuration again and swaps the registry in one synchronous step. Calls run one at a
   * time. A failed load keeps the registry in use, records the failure in `status.lastReload` and
   * leaves `status.state` alone. Works from the disabled and configuration-error states too.
   */
  reload(config?: string | A2aConfigDocument): Promise<A2aReloadResult>;
  /** The registry now in use, or undefined while A2A is not enabled. */
  registry(): PublicationRegistry | undefined;
  /** True when the store still holds tasks for this caller id (retained until retention removes them). */
  callerHasTasks(callerId: string): Promise<boolean>;
  /** Deletes expired terminal tasks/artifacts and message tombstones. A no-op when A2A is not enabled. */
  pruneExpired(now?: Date): Promise<{ removedTasks: number; removedMessages: number }>;
  abortWaits(): void;
  close(): void;
};

export async function createA2aHost(
  runtime: A2aRuntime,
  /** A file, or one owner's document in the Host's configuration. */
  config?: string | A2aConfigDocument,
  env: NodeJS.ProcessEnv = process.env,
  secrets?: SecretReader,
  /** Where this endpoint is served below the Host's origin; `handle` takes paths with it removed. */
  basePath = "",
): Promise<A2aHost> {
  let registry: PublicationRegistry | undefined;
  let invocations: A2aInvocations | undefined;
  let sweep: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const status: A2aHost["status"] = { state: "disabled" };
  const documentOf = (value: string | A2aConfigDocument): A2aConfigDocument =>
    typeof value === "string" ? a2aFileDocument(value) : value;
  let current = config === undefined ? undefined : documentOf(config);

  const scrub = (err: unknown, target: string | undefined): string =>
    scrubA2aPaths(err instanceof Error ? err.message : String(err), [
      target ? path.dirname(target) : undefined, env.STAGEFLOW_HOME, runtime.rootDir,
    ]);

  const describe = (loaded: PublicationRegistry): void => {
    if (loaded.configPath === undefined) delete status.configPath;
    else status.configPath = loaded.configPath;
    status.publicUrl = loaded.publicUrl;
    status.agentCardUrl = loaded.publicUrl + "/.well-known/agent-card.json";
    status.callers = loaded.callers().length;
    status.publications = loaded.summaries().length;
  };

  async function load(document: A2aConfigDocument): Promise<void> {
    const file = document.file();
    const text = await document.read();
    if (text === undefined) {
      throw new Error(file === undefined ? "No A2A configuration to load" : `ENOENT: no such file or directory, open '${file}'`);
    }
    const configPath = file === undefined ? undefined : await realpath(file);
    if (isA2aConfigTurnedOff(text)) {
      registry = undefined;
      status.state = "disabled";
      if (configPath !== undefined) status.configPath = configPath;
      for (const key of ["error", "publicUrl", "agentCardUrl", "callers", "publications"] as const) delete status[key];
      return;
    }
    const source = { configPath, baseDir: configPath === undefined ? document.baseDir() : path.dirname(configPath) };
    const loaded = await parsePublicationRegistry(text, source, env, secrets, basePath);
    if (invocations) {
      invocations.setRegistry(loaded);
    } else {
      invocations = createA2aInvocations(
        loaded,
        runtime.manager,
        runtime.runStore,
        runtime.rootDir,
        runtime.ownerResolver,
        runtime.a2aStore,
      );
      sweep = setInterval(() => {
        invocations!.pruneExpired().catch(() => undefined);
      }, RETENTION_SWEEP_INTERVAL_MS).unref();
    }
    registry = loaded;
    status.state = "enabled";
    delete status.error;
    describe(loaded);
  }

  if (current) {
    const file = current.file();
    if (file !== undefined) status.configPath = file;
    try {
      // A document that holds nothing and names no file is A2A not turned on.
      if (file !== undefined || (await current.read()) !== undefined) await load(current);
    } catch (err) {
      const message = scrub(err, file);
      status.state = "configuration_error";
      status.error = { code: "a2a_configuration_error", message };
      console.error(`stageflow: A2A configuration error: ${message}`);
    }
  }

  async function runReload(target: string | A2aConfigDocument | undefined): Promise<A2aReloadResult> {
    const at = new Date().toISOString();
    if (target !== undefined) current = documentOf(target);
    const file = current?.file() ?? status.configPath;
    try {
      if (!current) throw new Error("No A2A configuration file to load");
      await load(current);
      status.lastReload = { ok: true, at };
      return { ok: true };
    } catch (err) {
      const error = { code: "a2a_reload_failed", message: scrub(err, file) };
      status.lastReload = { ok: false, at, error };
      if (status.state === "configuration_error") status.error = { code: "a2a_configuration_error", message: error.message };
      return { ok: false, error };
    }
  }

  return {
    status,
    reload(target) {
      const run = queue.then(() => runReload(target));
      queue = run;
      return run;
    },
    registry: () => registry,
    callerHasTasks: async (callerId) => (await invocations?.hasTasksForCaller(callerId)) ?? false,
    async pruneExpired(now) {
      return (await invocations?.pruneExpired(now)) ?? { removedTasks: 0, removedMessages: 0 };
    },
    abortWaits() {
      invocations?.abortWaits();
    },
    close() {
      if (sweep) clearInterval(sweep);
      invocations?.close();
    },
    async handle(req, res, pathname) {
      const isRoute =
        pathname === "/a2a" ||
        pathname === "/.well-known/agent-card.json" ||
        pathname.startsWith(CONTRACT_ROUTE_PREFIX) ||
        pathname.startsWith(ARTIFACT_ROUTE_PREFIX);
      if (!isRoute) return false;
      const current = registry;
      const service = invocations;
      if (!current || !service) {
        respond(res, status.state === "disabled" ? 404 : 503, { error: "A2A unavailable" });
        return true;
      }
      const caller = current.authenticate(req.headers.authorization);
      if (!caller) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="stageflow-a2a"');
        respond(res, 401, { error: "Authentication required" });
        return true;
      }
      if (pathname.startsWith(ARTIFACT_ROUTE_PREFIX)) {
        if (req.method !== "GET") {
          res.setHeader("Allow", "GET");
          respond(res, 405, { error: "Method not allowed" });
          return true;
        }
        const segments = pathname.slice(ARTIFACT_ROUTE_PREFIX.length).split("/");
        if (segments.length !== 2) {
          respond(res, 404, { error: "Artifact not found" });
          return true;
        }
        try {
          const artifact = await service.readArtifact({ id: caller }, segments[0], segments[1]);
          res.writeHead(200, {
            "Content-Type": artifact.mediaType ?? "application/octet-stream",
            "Content-Length": artifact.bytes.length,
            "Cache-Control": "no-store",
            "Vary": "Authorization",
          });
          res.end(artifact.bytes);
        } catch {
          respond(res, 404, { error: "Artifact not found" });
        }
        return true;
      }
      const card = publicationCard(current, caller);
      if (pathname !== "/a2a") {
        if (req.method !== "GET") {
          res.setHeader("Allow", "GET");
          respond(res, 405, { error: "Method not allowed" });
        } else if (pathname === "/.well-known/agent-card.json") {
          respond(res, 200, AgentCard.toJSON(card));
        } else {
          const publication = current.get(caller, pathname.slice(CONTRACT_ROUTE_PREFIX.length));
          if (!publication) respond(res, 404, { error: "Contract not found" });
          else
            respond(res, 200, {
              contractVersion: 1,
              capability: publication.id,
              revision: publication.revision,
              executionEnabled: true,
              inputSchema: publication.inputSchema,
              outputSchema: publication.outputSchema,
              artifacts: publication.results.artifacts,
            });
        }
        return true;
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        respond(res, 405, { error: "Method not allowed" });
        return true;
      }
      if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
        respond(res, 415, { error: "Expected application/json" });
        return true;
      }
      if (Number(req.headers["content-length"]) > A2A_BODY_LIMIT) {
        respond(res, 413, { error: "Request too large" });
        return true;
      }
      const version = req.headers["a2a-version"];
      try {
        validateVersion(typeof version === "string" ? version : "0.3", card, "JSONRPC");
      } catch (error) {
        respond(res, 400, { jsonrpc: "2.0", id: null, error: JsonRpcTransportHandler.mapToJSONRPCError(error) });
        return true;
      }
      req.setTimeout(30_000, () => req.destroy());
      try {
        const body = await readBody(req);
        const context = new ServerCallContext({ user: { isAuthenticated: true, userName: caller }, requestedVersion: "1.0" });
        const result = await new JsonRpcTransportHandler(realHandler(card, service, current.publicUrl, current)).handle(body, context);
        respond(res, 200, result);
      } catch (error) {
        if (!res.destroyed) respond(res, error instanceof Error && error.message === "body_too_large" ? 413 : 400, { error: "Invalid request body" });
      } finally {
        req.setTimeout(0);
      }
      return true;
    },
  };
}
