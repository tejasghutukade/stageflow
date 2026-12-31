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

export function hostOwnerOnlyMessage(name: string, reason: string): string {
  return `MCP server "${name}" ${reason}, which only the Host's owner may use. Use a URL server with its own headers.`;
}

/** `entry` without the settings only the Host's owner may use. */
export function remoteOnlyFields(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(REMOTE_FIELDS.filter((field) => entry[field] !== undefined).map((field) => [field, entry[field]]));
}
