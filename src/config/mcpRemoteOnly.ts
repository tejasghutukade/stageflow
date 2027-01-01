/**
 * What an MCP entry may hold for an owner other than the Host's owner: a remote server that runs nothing on this Host
 * and reads nothing from its environment. The MCP adapter runs a value that starts with `!` as a command, and fills
 * `$env:NAME`, `{env:NAME}` and `${NAME}` from the Host's environment.
 */

const REMOTE_FIELDS = [
  "url",
  "headers",
  "httpTransport",
  "includeTools",
  "excludeTools",
  "exposeResources",
  "requestTimeoutMs",
  "approveTools",
  "disabled",
] as const;

const COMMAND_FIELDS = ["command", "socket", "requestHeadersCommand"] as const;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
}

const runsCommand = (value: string): boolean => value.startsWith("!") && !value.startsWith("!!");

function reasonFor(entry: Record<string, unknown>, commandFields: readonly string[], values: unknown[], filledValues: unknown[]): string | undefined {
  if (commandFields.some((field) => entry[field] !== undefined)) return "runs a command on this Host";
  const found = strings(values);
  if (found.some(runsCommand)) return "runs a command on this Host";
  if (found.some((value) => value.includes("$env:") || value.includes("{env:")) || strings(filledValues).some((value) => value.includes("${"))) {
    return "reads this Host's environment";
  }
  return undefined;
}

/**
 * Why `entry` is for the Host's owner only, or undefined. `filled` says `${NAME}` placeholders have been replaced, so
 * one that is left came from a value.
 */
export function hostOwnerOnlyReason(entry: Record<string, unknown>, filled = false): string | undefined {
  const values = [entry.url, entry.headers, entry.bearerToken, entry.oauth];
  return reasonFor(entry, COMMAND_FIELDS, values, filled ? values : []);
}

/** Fields, in every spelling, that name Host variables. A run drops them; a save refuses them. */
const ENV_FIELDS = ["env", "bearerTokenEnv", "bearer_token_env_var", "env_http_headers"] as const;

/** Why a save of `entry`, already normalised, is for the Host's owner only, or undefined. */
export function hostOwnerOnlySaveReason(entry: Record<string, unknown>): string | undefined {
  return hostOwnerOnlyReason(entry) ?? (ENV_FIELDS.some((field) => entry[field] !== undefined) ? "reads this Host's environment" : undefined);
}

/** The `oauth` settings an owner other than the Host's owner may have: a client it registered itself. */
const OWNER_CLIENT_FIELDS = ["clientId", "clientSecret", "scope"];

function isOwnerClient(oauth: unknown): oauth is Record<string, unknown> {
  if (oauth === null || typeof oauth !== "object" || Array.isArray(oauth)) return false;
  return typeof (oauth as { clientId?: unknown }).clientId === "string" &&
    Object.entries(oauth).every(([key, value]) => OWNER_CLIENT_FIELDS.includes(key) && typeof value === "string");
}

/** The client in `oauth`, when its filled values run nothing and read nothing of this Host. Other settings are dropped. */
export function ownerClientSettings(oauth: unknown): Record<string, unknown> | undefined {
  if (oauth === null || typeof oauth !== "object") return undefined;
  const client = pick(oauth as Record<string, unknown>, OWNER_CLIENT_FIELDS);
  return isOwnerClient(client) && hostOwnerOnlyReason({ oauth: client }, true) === undefined ? client : undefined;
}

/**
 * A sign-in setting this Host keeps for no owner but its own, or undefined. `false` turns sign-in off, so it stands.
 * `keepsClients`: the Host keeps sign-ins for the owner, so a client the owner registered stands too.
 */
export function unsupportedAuthField(entry: Record<string, unknown>, keepsClients = false): string | undefined {
  return ["bearerToken", "bearerTokenStore", "auth", "oauth"].find((field) => {
    const value = entry[field];
    return value !== undefined && value !== false && !(keepsClients && field === "oauth" && isOwnerClient(value));
  });
}

export function hostOwnerOnlyMessage(name: string, reason: string): string {
  return `MCP server "${name}" ${reason}, which only the Host's owner may use. Use a URL server with its own headers.`;
}

/** `entry` without the settings only the Host's owner may use. `keepsClients` as in `unsupportedAuthField`. */
export function remoteOnlyFields(entry: Record<string, unknown>, keepsClients = false): Record<string, unknown> {
  return pick(entry, keepsClients && isOwnerClient(entry.oauth) ? [...REMOTE_FIELDS, "oauth"] : REMOTE_FIELDS);
}

function pick(entry: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((field) => entry[field] !== undefined).map((field) => [field, entry[field]]));
}

/*
 * With `local_tool_servers` off, the same rules hold for every owner, the Host's included, except that `${NAME}`
 * placeholders and sign-in settings stay.
 */

const NO_LOCAL_TOOLS_COMMAND_FIELDS = [...COMMAND_FIELDS, "headersHelper"] as const;

/** What a URL entry keeps at run time: a field not named here is not passed on. */
const NO_LOCAL_TOOLS_FIELDS = [
  ...REMOTE_FIELDS,
  "type",
  "bearerToken",
  "bearerTokenStore",
  "auth",
  "oauth",
  "caFile",
  "protocolVersion",
  "tasks",
  "lifecycle",
  "idleTimeout",
  "timeout",
  "directTools",
  "toolPrefix",
  "searchKeywords",
  "debug",
  "trace",
] as const;

/** Why `entry` may not be used with `local_tool_servers` off, or undefined. `filled` as in `hostOwnerOnlyReason`. */
export function noLocalToolsReason(entry: Record<string, unknown>, filled = false): string | undefined {
  const values = [entry.url, entry.headers, entry.http_headers, entry.bearerToken, entry.oauth, entry.caFile];
  return reasonFor(entry, NO_LOCAL_TOOLS_COMMAND_FIELDS, values, filled ? values : []);
}

/** Why a save of `entry`, already normalised, is refused with `local_tool_servers` off, or undefined. */
export function noLocalToolsSaveReason(entry: Record<string, unknown>): string | undefined {
  return noLocalToolsReason(entry) ?? (ENV_FIELDS.some((field) => entry[field] !== undefined) ? "reads this Host's environment" : undefined);
}

export function withoutCommandAndEnvFields(entry: Record<string, unknown>): Record<string, unknown> {
  return pick(entry, NO_LOCAL_TOOLS_FIELDS);
}
