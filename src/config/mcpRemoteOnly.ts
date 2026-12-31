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

/**
 * Why `entry` is for the Host's owner only, or undefined. `filled` says `${NAME}` placeholders have been replaced, so
 * one that is left came from a value.
 */
export function hostOwnerOnlyReason(entry: Record<string, unknown>, filled = false): string | undefined {
  if (COMMAND_FIELDS.some((field) => entry[field] !== undefined)) return "runs a command on this Host";
  const values = strings([entry.url, entry.headers, entry.bearerToken, entry.oauth]);
  if (values.some(runsCommand)) return "runs a command on this Host";
  if (values.some((value) => value.includes("$env:") || value.includes("{env:") || (filled && value.includes("${")))) {
    return "reads this Host's environment";
  }
  return undefined;
}

/** Fields, in every spelling, that name Host variables. A run drops them; a save refuses them. */
const ENV_FIELDS = ["env", "bearerTokenEnv", "bearer_token_env_var", "env_http_headers"] as const;

/** Why a save of `entry`, already normalised, is for the Host's owner only, or undefined. */
export function hostOwnerOnlySaveReason(entry: Record<string, unknown>): string | undefined {
  return hostOwnerOnlyReason(entry) ?? (ENV_FIELDS.some((field) => entry[field] !== undefined) ? "reads this Host's environment" : undefined);
}

/** A sign-in setting this Host keeps for no owner but its own, or undefined. `false` turns sign-in off, so it stands. */
export function unsupportedAuthField(entry: Record<string, unknown>): string | undefined {
  return ["bearerToken", "bearerTokenStore", "auth", "oauth"].find((field) => entry[field] !== undefined && entry[field] !== false);
}

export function hostOwnerOnlyMessage(name: string, reason: string): string {
  return `MCP server "${name}" ${reason}, which only the Host's owner may use. Use a URL server with its own headers.`;
}

/** `entry` without the settings only the Host's owner may use. */
export function remoteOnlyFields(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(REMOTE_FIELDS.filter((field) => entry[field] !== undefined).map((field) => [field, entry[field]]));
}
