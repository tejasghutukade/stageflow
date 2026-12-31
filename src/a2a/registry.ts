import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { defaultSecretStore } from "../channels/registry.js";
import { getRequestOwner } from "../owner/context.js";
import { STORE_NAME_PATTERN, type SecretReader } from "../channels/secretStore.js";
import { loadPipeline } from "../config/loadPipeline.js";
import { compilePayloadSchema, isPayloadSchemaSubset } from "../envelope/payloadSchema.js";
import type { LoadedPipeline } from "../types/pipeline.js";

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const a2aIdentifier = identifier;
const publicationSchema = z.object({
  id: identifier,
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  project_root: z.string().min(1),
  pipeline: z.string().min(1),
  goal: z.string().trim().min(1),
  repository: z.string().trim().min(1).optional(),
  ref: z.string().trim().min(1).optional(),
  allowed_callers: z.array(identifier),
  input_schema: z.string().min(1).optional(),
  results: z.object({
    stage: identifier,
    include_payload: z.boolean().default(true),
    artifacts: z.array(z.string().regex(/^[^/\\.][^/\\]*$/)).default([]),
  }).strict(),
  caller_answerable_stages: z.array(identifier).default([]),
  /** Start every task from this stored pipeline revision hash instead of the files. Not with `channel`. */
  pipeline_revision: z.string().min(1).optional(),
  /** Start every task from the revision this channel points at when the task starts. Not with `pipeline_revision`. */
  channel: z.string().min(1).max(64).optional(),
}).strict().superRefine((data, ctx) => {
  if (data.pipeline_revision !== undefined && data.channel !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Set pipeline_revision or channel, not both",
      path: ["channel"],
    });
  }
  const hasRepo = data.repository !== undefined;
  const hasRef = data.ref !== undefined;
  if (hasRepo && !hasRef) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "repository requires ref",
      path: ["ref"],
    });
  }
  if (hasRef && !hasRepo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "ref requires repository",
      path: ["repository"],
    });
  }
});

export const A2A_CALLER_STORE_PREFIX = "a2a-caller.";

const callerSchema = z.object({
  id: identifier,
  token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  token_store: z.string().regex(STORE_NAME_PATTERN).optional(),
  allow_run_stage: z.boolean().default(false),
}).strict().refine((caller) => (caller.token_env === undefined) !== (caller.token_store === undefined), {
  message: "Exactly one of token_env or token_store is required",
});

const configSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean().optional(),
  public_url: z.string().url(),
  callers: z.array(callerSchema),
  publications: z.array(publicationSchema),
}).strict();

export type CallerConfig = z.infer<typeof callerSchema>;
export type PublicationConfig = z.infer<typeof publicationSchema>;
export type Publication = PublicationConfig & {
  revision: string;
  inputSchema: Record<string, unknown>;
  outputSchema: unknown;
};

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function tokenDigestHex(token: string): string {
  return digest(token).toString("hex");
}

function requireUnique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`);
}

export function normalizePublicUrl(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("public_url must be an HTTPS origin (HTTP allowed on loopback)");
  }
  return url.origin;
}

type PipelineStage = LoadedPipeline["stages"][number];

function terminalResultStages(loaded: LoadedPipeline): PipelineStage[] {
  if (loaded.dag.nodes.some((node) => node.clone_cap !== undefined)) return [];
  return loaded.stages.filter((stage) => !loaded.dag.childrenOf[stage.id]?.length);
}

function declaredArtifacts(stage: PipelineStage): string[] {
  return [...new Set(stage.pre_emit_checks?.flatMap((check) => (check.type === "artifact_declared" ? check.basename : [])) ?? [])];
}

function allowsOnlyFreeText(stage: PipelineStage): boolean {
  return stage.gate_kinds?.length === 1 && stage.gate_kinds[0] === "free_text";
}

export type PipelineStageOption = { id: string; entry: boolean; terminal: boolean; artifacts: string[]; freeTextOnly: boolean };

/** What a publication may pick from a pipeline, using the same rules publication validation enforces. */
export async function describePipelineStages(pipeline: string, projectRoot: string): Promise<PipelineStageOption[]> {
  const loaded = await loadPipeline(pipeline, { cwd: projectRoot, projectRoot });
  const terminal = new Set(terminalResultStages(loaded).map((stage) => stage.id));
  const entries = new Set(loaded.dag.roots);
  return loaded.stages.map((stage) => ({
    id: stage.id,
    entry: entries.has(stage.id),
    terminal: terminal.has(stage.id),
    artifacts: terminal.has(stage.id) ? declaredArtifacts(stage) : [],
    freeTextOnly: allowsOnlyFreeText(stage),
  }));
}

function validatePublication(config: PublicationConfig, loaded: LoadedPipeline, input: unknown): void {
  const result = terminalResultStages(loaded).find((stage) => stage.id === config.results.stage);
  if (!result) {
    throw new Error(`Publication ${config.id} requires a fixed terminal result stage without cloning`);
  }
  for (const root of loaded.dag.roots) {
    const stage = loaded.stages.find((candidate) => candidate.id === root)!;
    if (!isPayloadSchemaSubset(stage.clone_input_schema, input)) {
      throw new Error(`Publication ${config.id} input is incompatible with entry stage ${root}`);
    }
  }
  for (const id of config.caller_answerable_stages) {
    const stage = loaded.stages.find((candidate) => candidate.id === id);
    if (!stage || !allowsOnlyFreeText(stage)) {
      throw new Error(`Publication ${config.id} caller-answerable stage ${id} must allow only free_text`);
    }
  }
  const declared = new Set(declaredArtifacts(result));
  for (const name of config.results.artifacts) {
    if (!declared.has(name)) throw new Error(`Publication ${config.id} artifact ${name} needs an emit artifact check`);
  }
}

/** A publication whose input contract cannot be taken from its pipeline. `code` is part of the management API. */
export class PublicationInputSchemaError extends Error {
  constructor(readonly code: "a2a_input_schema_multiple_entries", message: string) {
    super(message);
    this.name = "PublicationInputSchemaError";
  }
}

/** Without an `input_schema` file, the contract is the single entry stage's `io.input.schema`. */
function entryStageInputSchema(config: PublicationConfig, loaded: LoadedPipeline): unknown {
  if (loaded.dag.roots.length !== 1) {
    throw new PublicationInputSchemaError(
      "a2a_input_schema_multiple_entries",
      `Publication ${config.id}: the pipeline has ${loaded.dag.roots.length} entry stages; pick an input schema file`,
    );
  }
  const root = loaded.dag.roots[0]!;
  return structuredClone(loaded.stages.find((stage) => stage.id === root)?.clone_input_schema);
}

async function readPublication(config: PublicationConfig): Promise<Publication> {
  const loaded = await loadPipeline(config.pipeline, { cwd: config.project_root, projectRoot: config.project_root });
  const input: unknown = config.input_schema === undefined
    ? entryStageInputSchema(config, loaded)
    : JSON.parse(await readFile(config.input_schema, "utf8"));
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`Publication ${config.id} needs an object schema`);
  compilePayloadSchema(input);
  validatePublication(config, loaded, input);
  const files = [...new Set([loaded.pipelinePath, ...Object.values(loaded.stageSources ?? {})
    .flatMap((source) => source.kind === "file" ? [source.path] : [])])].sort();
  const bodies = await Promise.all(files.map(async (file) => [file, await readFile(file, "utf8")]));
  const revision = digest(JSON.stringify({ config, loaded, input, bodies })).toString("hex");
  return {
    ...config,
    revision,
    inputSchema: input as Record<string, unknown>,
    outputSchema: loaded.stages.find((stage) => stage.id === config.results.stage)!.payload_schema,
  };
}

export type PublicationContract = {
  revision: string;
  inputSchema: Record<string, unknown>;
  outputSchema: unknown;
  artifacts: string[];
};

async function resolvePublicationPaths(entry: PublicationConfig, baseDir: string): Promise<PublicationConfig> {
  const root = await realpath(path.resolve(baseDir, entry.project_root));
  return {
    ...entry, project_root: root,
    pipeline: await realpath(path.resolve(root, entry.pipeline)),
    ...(entry.input_schema === undefined ? {} : { input_schema: await realpath(path.resolve(root, entry.input_schema)) }),
  };
}

/** Loads one publication the way the registry would, without registering it. Throws the same validation errors. */
export async function previewPublication(entry: PublicationConfig, baseDir: string): Promise<PublicationContract> {
  const publication = await readPublication(await resolvePublicationPaths(publicationSchema.parse(entry), baseDir));
  return {
    revision: publication.revision,
    inputSchema: publication.inputSchema,
    outputSchema: publication.outputSchema,
    artifacts: publication.results.artifacts,
  };
}

export function parsePublicationConfig(value: unknown): PublicationConfig {
  return publicationSchema.parse(value);
}

export class PublicationRegistry {
  constructor(
    readonly publicUrl: string,
    /** Undefined when the configuration is not kept in a file. */
    readonly configPath: string | undefined,
    private readonly publications: readonly Publication[],
    private readonly credentials: readonly { id: string; hash: Buffer; source: "store" | "env"; allow_run_stage: boolean }[],
  ) {}

  authenticate(authorization: string | undefined): string | undefined {
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);
    if (!match) return undefined;
    const hash = digest(match[1]);
    return this.credentials.find((credential) => timingSafeEqual(credential.hash, hash))?.id;
  }

  list(caller: string): Publication[] {
    return this.publications.filter((publication) => publication.allowed_callers.includes(caller))
      .map((publication) => structuredClone(publication));
  }

  get(caller: string, id: string): Publication | undefined {
    return this.list(caller).find((publication) => publication.id === id);
  }

  callers(): Array<{ id: string; source: "store" | "env" }> {
    return this.credentials.map(({ id, source }) => ({ id, source }));
  }

  /** True only when this caller's `allow_run_stage` is set. Missing callers are off. */
  allowsRunStage(id: string): boolean {
    return this.credentials.find((credential) => credential.id === id)?.allow_run_stage === true;
  }

  publicationConfigs(): Publication[] {
    return this.publications.map((publication) => structuredClone(publication));
  }

  summaries(): Array<{ id: string; name: string; revision: string }> {
    return this.publications.map(({ id, name, revision }) => ({ id, name, revision }));
  }

  async assertUnchanged(caller: string, id: string): Promise<void> {
    const publication = this.get(caller, id);
    if (!publication) throw new Error("Publication not found");
    const { revision: _revision, inputSchema: _input, outputSchema: _output, ...config } = publication;
    const current = await readPublication(config);
    if (current.revision !== publication.revision) throw new Error("Publication changed; reload the deployed configuration");
  }
}

/** True when the configuration carries `enabled: false`: turned off by the operator, contents kept. */
export function isA2aConfigTurnedOff(text: string): boolean {
  const raw: unknown = parse(text);
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && (raw as Record<string, unknown>).enabled === false);
}

export async function loadPublicationRegistry(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
  secrets?: SecretReader,
  basePath = "",
): Promise<PublicationRegistry> {
  const absolute = await realpath(configPath);
  return parsePublicationRegistry(await readFile(absolute, "utf8"), { configPath: absolute, baseDir: path.dirname(absolute) }, env, secrets, basePath);
}

export async function parsePublicationRegistry(
  text: string,
  source: { configPath: string | undefined; baseDir: string },
  env: NodeJS.ProcessEnv = process.env,
  secrets: SecretReader = { get: (name) => defaultSecretStore(getRequestOwner()).get(name) },
  /** Where the endpoint is served below the public origin, such as `/a2a-owners/<key>` for an owner's own. */
  basePath = "",
): Promise<PublicationRegistry> {
  const raw: unknown = parse(text);
  const defaultUrl = env.STAGEFLOW_PUBLIC_URL;
  const config = configSchema.parse(
    defaultUrl && raw && typeof raw === "object" && !Array.isArray(raw) && !("public_url" in raw)
      ? { ...raw, public_url: defaultUrl }
      : raw,
  );
  const origin = normalizePublicUrl(config.public_url);
  requireUnique(config.callers.map((caller) => caller.id), "caller ID");
  requireUnique(config.publications.map((publication) => publication.id), "publication ID");
  const credentials: Array<{ id: string; hash: Buffer; source: "store" | "env"; allow_run_stage: boolean }> = [];
  for (const caller of config.callers) {
    const allow_run_stage = caller.allow_run_stage;
    if (caller.token_store !== undefined) {
      const stored = await secrets.get(caller.token_store);
      if (!stored || !/^[0-9a-f]{64}$/.test(stored)) throw new Error(`Caller ${caller.id} has no token digest in the credential store entry ${caller.token_store}`);
      credentials.push({ id: caller.id, hash: Buffer.from(stored, "hex"), source: "store", allow_run_stage });
      continue;
    }
    const token = env[caller.token_env!];
    if (!token || /\s/.test(token) || token.length < 32) throw new Error(`Caller ${caller.id} requires a token of at least 32 characters in ${caller.token_env}`);
    credentials.push({ id: caller.id, hash: digest(token), source: "env", allow_run_stage });
  }
  requireUnique(credentials.map((credential) => credential.hash.toString("hex")), "caller credential");
  const publications: Publication[] = [];
  for (const entry of config.publications) {
    requireUnique(entry.allowed_callers, `caller in publication ${entry.id}`);
    requireUnique(entry.results.artifacts, `artifact in publication ${entry.id}`);
    requireUnique(entry.caller_answerable_stages, `answerable stage in publication ${entry.id}`);
    if (entry.allowed_callers.some((id) => !credentials.some((caller) => caller.id === id))) {
      throw new Error(`Publication ${entry.id} refers to an unknown caller`);
    }
    publications.push(await readPublication(await resolvePublicationPaths(entry, source.baseDir)));
  }
  return new PublicationRegistry(origin + basePath, source.configPath, publications, credentials);
}
