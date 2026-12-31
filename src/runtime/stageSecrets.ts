import { readFileSync } from "node:fs";
import { isConfinedOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { shouldRegisterValue } from "../logging/redact.js";
import { readMcpSecrets } from "../config/mcpHostCatalog.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  attemptCredentialsDir,
  cleanupCredentialsDir,
  ensureStageAskpassHelper,
  materialiseCredentialFile,
  materialiseSecretBytes,
  readFileCredentialRegistry,
} from "./credentialMaterialisation.js";
import {
  defaultSecretDelivery,
  type StageSecretDecl,
} from "./stageSecretDecl.js";
import type { ResolvedStageGrants } from "./stageEnvironment.js";
import { isForeverDeniedSecret } from "./stageEnvironment.js";
import { defineErrorTag } from "../effect/errorTag.js";

export type SecretRegistryEntry =
  | { kind: "env"; name: string }
  | { kind: "file"; name: string; source: string; pointerVar: string }
  /** A secret saved from the console (Settings → Project MCP). It only fills `${NAME}` in MCP servers; never the stage environment. */
  | { kind: "console"; name: string; owner?: OwnerScope };

export type SecretRegistry = Map<string, SecretRegistryEntry>;

export class SecretUnavailableError extends Error {
  declare readonly _tag: "SecretUnavailableError";
  readonly code = "secret_unavailable" as const;
  readonly secretName: string;

  constructor(secretName: string) {
    super(`secret_unavailable: registered secret "${secretName}" has no value on this Host`);
    this.name = "SecretUnavailableError";
    this.secretName = secretName;
  }
}

defineErrorTag(SecretUnavailableError, "SecretUnavailableError");

function readEnvSecretValue(
  name: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const plain = env[name];
  const fileKey = `${name}_FILE`;
  const filePath = env[fileKey];
  const hasPlain = plain !== undefined && plain.length > 0;
  const hasFile = filePath !== undefined && filePath.length > 0;
  if (hasPlain && hasFile) {
    throw new Error(`Set only one of ${name} or ${fileKey}, not both`);
  }
  if (hasFile) {
    return readFileSync(filePath!, "utf8").replace(/\r?\n$/, "");
  }
  if (hasPlain) return plain;
  return undefined;
}

/**
 * The secrets `owner` (default: the current one) may declare: env NAME/_FILE and file-credentials under
 * $STAGEFLOW_HOME for the Host owner, and the owner's console secrets. Another owner gets only the latter.
 */
export async function loadSecretRegistry(
  env: NodeJS.ProcessEnv = process.env,
  home: string = globalStageflowHome(),
  owner?: OwnerScope,
): Promise<SecretRegistry> {
  const registry: SecretRegistry = new Map();
  if (!isConfinedOwner(owner)) addHostSecrets(registry, env, home);
  // Console-stored MCP secrets: a stage may declare them so its `mcp:` servers can be filled.
  try {
    for (const name of Object.keys(await readMcpSecrets(home, undefined, owner))) {
      if (!isForeverDeniedSecret(name) && !registry.has(name)) {
        registry.set(name, { kind: "console", name, ...(owner !== undefined ? { owner } : {}) });
      }
    }
  } catch {
    // A corrupt host-state file is reported by the MCP routes; it must not stop other stages.
  }
  return registry;
}

function addHostSecrets(registry: SecretRegistry, env: NodeJS.ProcessEnv, home: string): void {
  const fileCreds = readFileCredentialRegistry(home);
  for (const [name, entry] of Object.entries(fileCreds)) {
    if (isForeverDeniedSecret(name)) continue;
    registry.set(name, {
      kind: "file",
      name,
      source: entry.source,
      pointerVar: entry.pointerVar,
    });
  }
  // Well-known env secrets are always registered when present or when declared
  // (presence checked at resolve time). Register common names so validate can
  // distinguish unknown vs unavailable.
  for (const name of [
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
  ]) {
    if (!registry.has(name)) {
      registry.set(name, { kind: "env", name });
    }
  }
  // Any Host env var with a sibling `_FILE` or non-empty value that looks like a
  // registered secret name from STAGEFLOW_SECRET_REGISTRY (comma list) is also
  // env-kind.
  const extra = env.STAGEFLOW_SECRET_REGISTRY?.split(",") ?? [];
  for (const raw of extra) {
    const name = raw.trim();
    if (!name || isForeverDeniedSecret(name) || registry.has(name)) continue;
    registry.set(name, { kind: "env", name });
  }
}

export type ResolveStageSecretsInput = {
  decls: readonly StageSecretDecl[] | undefined;
  registry: SecretRegistry;
  hostEnv: NodeJS.ProcessEnv;
  attemptDir: string;
  home?: string;
};

export type ResolveStageSecretsResult = {
  grants: ResolvedStageGrants;
  warnings: string[];
  knownValues: Array<{ name: string; value: string }>;
  credentialDirs: string[];
};

/** Presence-only check (no materialisation) for preflight / start gates. */
export async function assertSecretPresent(
  name: string,
  registry: SecretRegistry,
  hostEnv: NodeJS.ProcessEnv,
  home?: string,
): Promise<void> {
  if (isForeverDeniedSecret(name)) {
    throw new Error(`secret "${name}" is permanently denied`);
  }
  const entry = registry.get(name);
  if (entry === undefined) {
    throw new Error(`stage.unknown_secret: "${name}"`);
  }
  if (entry.kind === "file") {
    try {
      readFileSync(entry.source, "utf8");
    } catch {
      throw new SecretUnavailableError(name);
    }
    return;
  }
  if (entry.kind === "console") {
    if (!(await readMcpSecretValue(name, home, entry.owner))) throw new SecretUnavailableError(name);
    return;
  }
  const value = readEnvSecretValue(name, hostEnv);
  if (value === undefined || value === "") {
    throw new SecretUnavailableError(name);
  }
}

async function readMcpSecretValue(name: string, home?: string, owner?: OwnerScope): Promise<string | undefined> {
  try {
    return (await readMcpSecrets(home, undefined, owner))[name];
  } catch {
    return undefined;
  }
}

function materialiseGitAskpassGrant(
  grantEnv: Record<string, string>,
  credentialDirs: string[],
  opts: {
    attemptDir: string;
    secretName: string;
    value: string;
    home?: string;
  },
): void {
  const destDir = attemptCredentialsDir(opts.attemptDir, opts.secretName);
  const tokenFile = materialiseSecretBytes({
    contents: opts.value,
    destDir,
    destBasename: "token",
  });
  credentialDirs.push(destDir);
  grantEnv.GIT_ASKPASS = ensureStageAskpassHelper(opts.home);
  grantEnv.GIT_TERMINAL_PROMPT = "0";
  grantEnv.STAGEFLOW_GIT_ASKPASS_TOKEN_FILE = tokenFile.destPath;
}

export async function resolveStageSecrets(
  input: ResolveStageSecretsInput,
): Promise<ResolveStageSecretsResult> {
  const decls = input.decls ?? [];
  const warnings: string[] = [];
  const grantEnv: Record<string, string> = {};
  const knownValues: Array<{ name: string; value: string }> = [];
  const credentialDirs: string[] = [];
  const registeredNames = [...input.registry.keys()];
  const declaredNames = decls.map((d) => d.name);

  for (const decl of decls) {
    if (isForeverDeniedSecret(decl.name)) {
      throw new Error(`secret "${decl.name}" is permanently denied`);
    }
    const entry = input.registry.get(decl.name);
    if (entry === undefined) {
      throw new Error(`stage.unknown_secret: "${decl.name}"`);
    }

    if (entry.kind === "console") {
      const stored = await readMcpSecretValue(decl.name, input.home, entry.owner);
      if (!stored) throw new SecretUnavailableError(decl.name);
      if (shouldRegisterValue(stored)) knownValues.push({ name: decl.name, value: stored });
      warnings.push(`secrets: ${decl.name} is a console secret; it fills MCP servers only and is not set in the stage environment`);
      continue;
    }

    if (entry.kind === "file") {
      const destDir = attemptCredentialsDir(input.attemptDir, decl.name);
      const homeRoot = input.home ?? globalStageflowHome();
      const copied = materialiseCredentialFile({
        sourcePath: entry.source,
        destDir,
        allowedRoot: homeRoot,
      });
      credentialDirs.push(destDir);
      grantEnv[entry.pointerVar] = copied.destPath;
      const contents = readFileSync(copied.destPath, "utf8");
      if (shouldRegisterValue(contents)) {
        knownValues.push({ name: decl.name, value: contents });
      }
      if (decl.as === "env") {
        warnings.push(
          `secrets: ${decl.name} granted as: env (value present in stage environment)`,
        );
        grantEnv[decl.name] = contents;
      }
      continue;
    }

    const value = readEnvSecretValue(decl.name, input.hostEnv);
    if (value === undefined || value === "") {
      throw new SecretUnavailableError(decl.name);
    }
    knownValues.push({ name: decl.name, value });

    const delivery =
      decl.as === "env" ? "env" : defaultSecretDelivery(decl.name);

    if (delivery === "env") {
      if (decl.as === "env") {
        warnings.push(
          `secrets: ${decl.name} granted as: env (value present in stage environment)`,
        );
      }
      grantEnv[decl.name] = value;
      if (defaultSecretDelivery(decl.name) === "helper") {
        materialiseGitAskpassGrant(grantEnv, credentialDirs, {
          attemptDir: input.attemptDir,
          secretName: decl.name,
          value,
          home: input.home,
        });
      }
      continue;
    }

    materialiseGitAskpassGrant(grantEnv, credentialDirs, {
      attemptDir: input.attemptDir,
      secretName: decl.name,
      value,
      home: input.home,
    });
  }

  return {
    grants: {
      env: grantEnv,
      registeredSecretNames: registeredNames,
      declaredSecretNames: declaredNames,
    },
    warnings,
    knownValues,
    credentialDirs,
  };
}

export { cleanupCredentialsDir };
