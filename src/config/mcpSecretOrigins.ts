import { sha256Hex } from "../util/canonicalJson.js";

/**
 * Which server a console MCP secret belongs to; it is filled into no other. A URL server's secret is bound to its
 * origin, a local command's to the server name, and one of a server whose whole url is a secret to the server name,
 * that secret's name and a digest of the origin its value has. `null` = it must be entered again (its server moved or
 * was removed, or servers on different origins name it); no record = not bound yet.
 */
export type McpSecretOrigins = Record<string, string | null>;

type Servers = Record<string, Record<string, unknown>>;
/** The console secrets by name: a url that is itself one is bound by the origin of its value. */
type Secrets = Readonly<Record<string, string>>;

const PLACEHOLDER = /\$\{([^}]*)\}/g;
const ENV_NAME = /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/;
const URL_MARK = "sfsecretmark";
const WHOLE_PLACEHOLDER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** The fields of a URL entry a console secret may fill: its url, headers and sign-in settings. */
export const URL_SECRET_FIELDS = ["url", "headers", "bearerToken", "oauth"] as const;
const COMMAND_SECRET_FIELDS = ["command", "args", "env", "cwd"] as const;

/** Every `${NAME}` an entry would have a console secret fill. */
export function mcpSecretReferences(entry: Record<string, unknown>): Set<string> {
  const found = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(PLACEHOLDER)) {
        const name = ENV_NAME.exec(match[1] ?? "")?.[1];
        if (name !== undefined) found.add(name);
      }
    } else if (value !== null && typeof value === "object") {
      Object.values(value).forEach(scan);
    }
  };
  for (const field of typeof entry.url === "string" ? URL_SECRET_FIELDS : COMMAND_SECRET_FIELDS) scan(entry[field]);
  return found;
}

function httpOrigin(url: string): { origin: string; host: string } | undefined {
  try {
    const { protocol, origin, host } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? { origin, host } : undefined;
  } catch {
    return undefined;
  }
}

/** The digest keeps the host of a secret url out of the catalog. */
const wholeUrlBinding = (server: string, secret: string, origin: string): string =>
  `url:${server}:${secret}:${sha256Hex(origin)}`;

/** Whether the url, once filled, still has the origin its secrets are bound to. */
export function urlMatchesBinding(url: string, binding: string): boolean {
  const origin = httpOrigin(url)?.origin;
  if (origin === undefined) return false;
  return binding.startsWith("url:") ? binding.endsWith(`:${sha256Hex(origin)}`) : binding === origin;
}

/** True when `binding` is to the server's name, so it must not outlive the server. */
export function isBoundToServerName(binding: string, server: string): boolean {
  return binding === `command:${server}` || binding.startsWith(`url:${server}:`);
}

/** Undefined when the url's host cannot be told without a secret or an unset variable: such an entry is given none. */
export function mcpEntryOrigin(
  server: string,
  entry: Record<string, unknown>,
  secrets: Secrets,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (typeof entry.url !== "string") return `command:${server}`;
  const whole = WHOLE_PLACEHOLDER.exec(entry.url)?.[1];
  if (whole !== undefined && Object.hasOwn(secrets, whole)) {
    const filled = httpOrigin(secrets[whole]!);
    return filled && wholeUrlBinding(server, whole, filled.origin);
  }
  // Whatever cannot be filled here is marked: it may stand in the path or query, never in the host.
  const url = entry.url.replace(PLACEHOLDER, (_match, inner: string) => {
    const parsed = ENV_NAME.exec(inner);
    if (!parsed || Object.hasOwn(secrets, parsed[1]!)) return URL_MARK;
    return env[parsed[1]!] ?? parsed[2] ?? URL_MARK;
  });
  const filled = httpOrigin(url);
  return filled === undefined || filled.host.includes(URL_MARK) ? undefined : filled.origin;
}

/** The origins of the console entries that name `secret`; undefined stands for one that cannot be told. */
export function originsNaming(
  secret: string,
  servers: Servers,
  secrets: Secrets,
  env: NodeJS.ProcessEnv,
): Set<string | undefined> {
  const found = new Set<string | undefined>();
  for (const [server, entry] of Object.entries(servers)) {
    if (mcpSecretReferences(entry).has(secret)) found.add(mcpEntryOrigin(server, entry, secrets, env));
  }
  return found;
}

/**
 * Binds each secret that has no record to the origin of the console entries that name it. Entries that disagree
 * leave it to be entered again, so a later removal or move cannot hand it to the one left. True when anything changed.
 */
export function bindUnrecordedSecrets(
  servers: Servers,
  records: McpSecretOrigins,
  secrets: Secrets,
  env: NodeJS.ProcessEnv,
): boolean {
  let changed = false;
  for (const name of Object.keys(secrets)) {
    if (Object.hasOwn(records, name)) continue;
    const [origin, ...others] = originsNaming(name, servers, secrets, env);
    if (others.length > 0) records[name] = null;
    else if (origin !== undefined) records[name] = origin;
    else continue;
    changed = true;
  }
  return changed;
}

/**
 * An entry whose origin cannot be told has no record for the secrets it names. Before it is replaced or removed they
 * are marked to be entered again, so the next entry to name one does not count as its first use.
 */
export function clearUnrecordedSecrets(names: Iterable<string>, records: McpSecretOrigins, secrets: Secrets): void {
  for (const name of names) {
    if (Object.hasOwn(secrets, name) && !Object.hasOwn(records, name)) records[name] = null;
  }
}
