/**
 * Which server a console MCP secret belongs to. A URL server's secret is bound to its origin, a local command's to
 * the server name (as are those of a server whose whole url is a secret), and it is filled into no other. `null` = the server moved and the secret must be entered again;
 * no record = not bound yet.
 */
export type McpSecretOrigins = Record<string, string | null>;

type Servers = Record<string, Record<string, unknown>>;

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

/** Undefined when the url's host cannot be told without a secret or an unset variable: such an entry is given none. */
export function mcpEntryOrigin(
  server: string,
  entry: Record<string, unknown>,
  secretNames: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (typeof entry.url !== "string") return `command:${server}`;
  const whole = WHOLE_PLACEHOLDER.exec(entry.url)?.[1];
  if (whole !== undefined && secretNames.has(whole)) return `url:${server}`;
  // Whatever cannot be filled here is marked: it may stand in the path or query, never in the host.
  const url = entry.url.replace(PLACEHOLDER, (_match, inner: string) => {
    const parsed = ENV_NAME.exec(inner);
    if (!parsed || secretNames.has(parsed[1]!)) return URL_MARK;
    return env[parsed[1]!] ?? parsed[2] ?? URL_MARK;
  });
  try {
    const { protocol, origin, host } = new URL(url);
    if ((protocol !== "http:" && protocol !== "https:") || host.includes(URL_MARK)) return undefined;
    return origin;
  } catch {
    return undefined;
  }
}

/** The origins of the console entries that name `secret`; undefined stands for one that cannot be told. */
export function originsNaming(
  secret: string,
  servers: Servers,
  secretNames: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Set<string | undefined> {
  const found = new Set<string | undefined>();
  for (const [server, entry] of Object.entries(servers)) {
    if (mcpSecretReferences(entry).has(secret)) found.add(mcpEntryOrigin(server, entry, secretNames, env));
  }
  return found;
}

/** Binds each secret that has no record and is named by entries of one origin only. True when anything changed. */
export function bindUnrecordedSecrets(
  servers: Servers,
  records: McpSecretOrigins,
  secretNames: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): boolean {
  let changed = false;
  for (const name of secretNames) {
    if (Object.hasOwn(records, name)) continue;
    const [origin, ...others] = originsNaming(name, servers, secretNames, env);
    if (origin === undefined || others.length > 0) continue;
    records[name] = origin;
    changed = true;
  }
  return changed;
}
