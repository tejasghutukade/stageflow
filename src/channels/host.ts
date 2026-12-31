import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { runEffect } from "../effect/runEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { StageChannel, StageConfig } from "../types/stage.js";
import { ChannelRegistry, type ChannelRegistryOptions } from "./registry.js";
import { noteFeatureUsed } from "../telemetry/featureUsage.js";
import { ChannelError, type ChannelErrorCode } from "./errors.js";
import { ChannelSends } from "./ledger.js";
import { channelKey, channelTarget, stageChannelLimit, validateStageChannels } from "./stageChannels.js";
import type { OutboundMessage } from "./types.js";
export type ChannelSendInput = { channel?: string; text: string; subject?: string; operationKey: string };
export type ChannelSendResult = {
  channel: string;
  connection: string;
  providerMessageId?: string;
  submittedAt: string;
  warnings?: string[];
};
export type StageChannels = { send(input: ChannelSendInput): Promise<ChannelSendResult> };

export const MAX_MESSAGE_TEXT = 65536;
const WORKER_TIMEOUT_MS = 65000;

const sendSchema = z.object({
  channel: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(MAX_MESSAGE_TEXT),
  subject: z.string().min(1).max(998).regex(/^[^\r\n]*$/).optional(),
  operationKey: z.string().min(1).max(120),
}).strict();

/** Registry options. `owner` chooses whose secrets this host reads. */
export type ChannelHostOptions = Omit<ChannelRegistryOptions, "cwd"> & {
  /**
   * The host serves its owner's connections whatever project a run is in, instead of only runs in `cwd`. An owner
   * other than the Host owner has one connections file for all its projects.
   */
  ownerWide?: boolean;
};

export class ChannelHost {
  readonly sends: ChannelSends;
  readonly cwd: string;
  readonly owner: OwnerScope;
  readonly ownerWide: boolean;
  private loaded: ChannelRegistry | undefined;
  private opening: Promise<void> | undefined;
  /** Reads started, and the newest one `loaded` came from: a read that finishes late never replaces a newer one. */
  private reads = 0;
  private applied = 0;
  private releasing: Promise<void> | undefined;
  constructor(cwd: string, private readonly options: ChannelHostOptions) {
    this.cwd = path.resolve(cwd);
    this.owner = options.owner;
    this.ownerWide = options.ownerWide === true;
    this.sends = new ChannelSends(options.scope ?? this.cwd, this.owner);
  }

  /** The connections read by `open`. */
  get registry(): ChannelRegistry {
    if (!this.loaded) throw new ChannelError("CHANNEL_STORAGE_FAILED");
    return this.loaded;
  }

  get isOpen(): boolean {
    return this.loaded !== undefined;
  }

  /** Reads the connections once. A read that fails is tried again by the next call. */
  async open(): Promise<this> {
    if (!this.loaded) {
      this.opening ??= this.reload().finally(() => { this.opening = undefined; });
      await this.opening;
    }
    return this;
  }

  /** Re-reads the connections after an edit. A configuration that no longer loads keeps the old registry. */
  async reload(): Promise<void> {
    const read = ++this.reads;
    const registry = await ChannelRegistry.open({ cwd: this.cwd, ...registryOptions(this.options) });
    if (read > this.applied) {
      this.applied = read;
      this.loaded = registry;
    }
  }

  /** Stops accepting sends and waits for the ones already in flight. */
  stop(): Promise<void> {
    this.releasing ??= (async () => {
      this.sends.setAccepting(false);
      await this.sends.drain();
    })();
    return this.releasing;
  }
}

function registryOptions(options: ChannelHostOptions): Omit<ChannelRegistryOptions, "cwd"> {
  const { ownerWide: _ownerWide, ...rest } = options;
  return rest;
}

/** A new host for `cwd`; `open` it before reading its registry. Callers that must share a ledger pass the same instance. */
export function createChannelHost(
  cwd: string,
  options: ChannelHostOptions,
): ChannelHost {
  return new ChannelHost(cwd, options);
}

/** Fails with the first problem found. Static only: no network, no secret reads. */
export function validateStageChannelConnections(host: ChannelHost, stage: Pick<StageConfig, "id" | "channels">): void {
  const [first] = validateStageChannels(host.registry, stage);
  if (first) throw new ChannelError(first.code, false, { connectionId: stage.channels?.find(channel => channelKey(channel) === first.key)?.connection });
}

/**
 * Removes every variable the loaded connections point at, and its `_FILE` form, from a worker
 * environment. It reads the names from the same registry the host sends with, so the variables
 * stripped always belong to the file the host actually loaded. A file that cannot be loaded
 * leaves the environment unchanged.
 */
export function channelsWorkerEnvironment(env: NodeJS.ProcessEnv, host: ChannelHost): NodeJS.ProcessEnv {
  const result = { ...env };
  let names: string[];
  try {
    names = host.registry.envSecretNames();
  } catch {
    return result;
  }
  for (const name of names) {
    delete result[name];
    delete result[`${name}_FILE`];
  }
  return result;
}

function pick(channels: readonly StageChannel[], requested: string | undefined): StageChannel {
  if (requested !== undefined) {
    const found = channels.find(channel => channelKey(channel) === requested);
    if (!found) throw new ChannelError("CHANNEL_UNAUTHORIZED");
    return found;
  }
  if (channels.length === 1) return channels[0]!;
  throw new ChannelError("CHANNEL_INVALID_INPUT", false, { field: "channel" });
}

function hashOf(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function channelSync<A>(run: () => A, connectionId?: string): Effect.Effect<A, ChannelError> {
  return Effect.try({ try: run, catch: (error) => channelFailure(error, connectionId) });
}

function channelFailure(error: unknown, connectionId?: string): ChannelError {
  return error instanceof ChannelError
    ? error
    : new ChannelError("CHANNEL_CONNECTION_FAILED", false, connectionId === undefined ? undefined : { connectionId });
}

function stageChannelSendEffect(
  host: ChannelHost,
  declared: readonly StageChannel[],
  tooMany: boolean,
  stageId: string,
  runId: string,
  raw: ChannelSendInput,
): Effect.Effect<ChannelSendResult, ChannelError> {
  return Effect.gen(function* () {
    if (tooMany) return yield* Effect.fail(new ChannelError("CHANNEL_INVALID_INPUT"));
    const parsed = sendSchema.safeParse(raw);
    if (!parsed.success) return yield* Effect.fail(new ChannelError("CHANNEL_INVALID_INPUT"));
    const input = parsed.data;
    const channel = yield* channelSync(() => pick(declared, input.channel));
    if (!channel.operations.includes("send")) return yield* Effect.fail(new ChannelError("CHANNEL_UNAUTHORIZED", false, { connectionId: channel.connection }));
    const key = channelKey(channel);
    const connectionId = channel.connection;
    const target = yield* channelSync(() => host.registry.validateTarget(connectionId, channelTarget(channel)), connectionId);
    const provider = yield* channelSync(() => host.registry.providerFor(connectionId), connectionId);
    const connection = yield* Effect.tryPromise({
      try: () => host.registry.resolve(connectionId),
      catch: (error): ChannelError => channelFailure(error, connectionId),
    });
    const message: OutboundMessage = { text: input.text, ...(input.subject !== undefined ? { subject: input.subject } : {}) };
    const operationKey = hashOf([runId, stageId, key, input.operationKey]);
    noteFeatureUsed("channel");
    const receipt = yield* Effect.tryPromise({
      try: () => host.sends.send(
        { connectionId, operationKey, hash: hashOf([key, connectionId, channelTarget(channel), message]) },
        () => provider.send(connection, target, message, { operationKey, runId, stageId }),
      ),
      catch: (error): ChannelError => error instanceof ChannelError
        ? error
        : new ChannelError("CHANNEL_CONNECTION_FAILED", false, { connectionId }),
    });
    return {
      channel: key,
      connection: connectionId,
      ...(receipt.providerMessageId !== undefined ? { providerMessageId: receipt.providerMessageId } : {}),
      submittedAt: receipt.submittedAt,
      ...(receipt.warnings?.length ? { warnings: receipt.warnings } : {}),
    };
  });
}

/**
 * Host-side authorization and delivery for one stage. The target comes from the stage's
 * frozen `channels`, never from the caller. The caller's operation key is bound to the run,
 * stage and channel before it reaches the ledger.
 */
export function stageChannels(host: ChannelHost, stage: StageConfig, runId: string): StageChannels {
  const declared = structuredClone(stage.channels ?? []);
  const stageId = stage.id;
  const tooMany = declared.length > stageChannelLimit();
  return {
    async send(raw) {
      await host.open();
      return runEffect(stageChannelSendEffect(host, declared, tooMany, stageId, runId, raw));
    },
  };
}

export function channelFault(error: unknown): { code: ChannelErrorCode; retryable: boolean } {
  return error instanceof ChannelError
    ? { code: error.code, retryable: error.retryable }
    : { code: "CHANNEL_CONNECTION_FAILED", retryable: false };
}

/** The inherited IPC channel identifies the child; no caller-provided run or stage identity is accepted. */
export function workerStageChannels(): StageChannels {
  return {
    send(input) {
      return new Promise((resolve, reject) => {
        if (!process.connected || !process.send) { reject(new ChannelError("CHANNEL_UNAUTHORIZED")); return; }
        const requestId = randomUUID();
        const finish = (error?: ChannelError, result?: ChannelSendResult): void => {
          clearTimeout(timer);
          process.off("message", receive);
          process.off("disconnect", disconnected);
          if (error) reject(error); else resolve(result!);
        };
        const disconnected = (): void => finish(new ChannelError("CHANNEL_SEND_OUTCOME_UNKNOWN"));
        const receive = (message: unknown): void => {
          const response = message as { type?: string; requestId?: string; receipt?: ChannelSendResult; error?: { code: ChannelErrorCode; retryable: boolean } };
          if (response?.type !== "channel.response" || response.requestId !== requestId) return;
          finish(response.error ? new ChannelError(response.error.code, response.error.retryable) : undefined, response.receipt);
        };
        const timer = setTimeout(disconnected, WORKER_TIMEOUT_MS);
        process.on("message", receive);
        process.once("disconnect", disconnected);
        process.send({ type: "channel.send", requestId, input }, error => { if (error) disconnected(); });
      });
    },
  };
}
