/**
 * Allow, Ask or Off per MCP tool, and what of a tool was approved. A tool's name, description, input schema and
 * annotations are text the server wrote: one that is new, or differs from what was approved, is Off until a person
 * sets it again. Pure; `mcpHostCatalog` keeps the records, beside the console's server list.
 */
import { redact } from "../logging/redact.js";
import { canonicalJson, sha256Hex } from "../util/canonicalJson.js";

export type McpToolState = "allow" | "ask" | "off";

export const MCP_TOOL_STATES: readonly McpToolState[] = ["allow", "ask", "off"];

/** One tool as a server lists it. A resource is the tool the adapter makes of it, with its `uri`. */
export type McpListedTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
  uri?: string;
};

/** `shown` leaves out the annotations, which the adapter's cache does not keep and the model is not given. */
export type McpToolDigest = { full: string; shown: string };

export type McpSeenTool = McpToolDigest & { description?: string };

/** What was approved and what was last listed. */
export type McpPinSection = {
  approved: Record<string, McpToolDigest>;
  seen: Record<string, McpSeenTool>;
};

export type McpPinKind = "tools" | "resources";

export type McpServerPins = {
  /** Set on a server newly added from the console or API: what it lists first is Ask, not Allow. */
  initial?: "ask";
  tools?: McpPinSection;
  resources?: McpPinSection;
  approveTools?: string[];
  excludeTools?: string[];
};

export type McpToolPins = Record<string, McpServerPins>;

export type McpToolVerdict = { state: McpToolState; pending?: "new" | "changed" };

export type McpListing = { tools: readonly McpListedTool[]; resources?: readonly McpListedTool[] };

const own = <T>(record: Record<string, T> | undefined, name: string): T | undefined =>
  record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined;

/** The adapter's name for the tool that reads a resource. */
export function resourceToolName(resource: string): string {
  let result = resource.replace(/[^a-zA-Z0-9]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
  if (!result || /^\d/.test(result)) result = `resource${result ? `_${result}` : ""}`;
  return `read_${result}`;
}

/** The digest of every entry a server lists under one name; usually there is one. */
export function toolDigest(entries: readonly McpListedTool[]): McpToolDigest {
  const of = (full: boolean) =>
    sha256Hex(canonicalJson(entries.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema,
      uri: tool.uri,
      ...(full ? { annotations: tool.annotations } : {}),
    })).map((entry) => canonicalJson(entry)).sort()));
  return { full: of(true), shown: of(false) };
}

function seenOf(listed: readonly McpListedTool[]): Record<string, McpSeenTool> {
  const byName = new Map<string, McpListedTool[]>();
  for (const tool of listed) byName.set(tool.name, [...(byName.get(tool.name) ?? []), tool]);
  return Object.fromEntries([...byName].map(([name, entries]) => {
    const description = entries[0]!.description;
    return [name, { ...toolDigest(entries), ...(description !== undefined ? { description } : {}) }];
  }));
}

function listSection(record: McpServerPins, kind: McpPinKind, listed: readonly McpListedTool[]): McpServerPins {
  const seen = seenOf(listed);
  const section = record[kind];
  if (section !== undefined) return { ...record, [kind]: { approved: section.approved, seen } };
  const approved = Object.fromEntries(Object.entries(seen).map(([name, { full, shown }]) => [name, { full, shown }]));
  return {
    ...record,
    [kind]: { approved, seen },
    ...(record.initial === "ask" && listed.length > 0
      ? { approveTools: [...new Set([...(record.approveTools ?? []), ...Object.keys(seen)])] }
      : {}),
  };
}

/**
 * `record` after a server listed `listing`. The first listing of a server is what gets approved; later ones only say
 * what is there now. A server that has listed no resources by then has none approved.
 */
export function withListing(record: McpServerPins | undefined, listing: McpListing): McpServerPins {
  const current = record ?? {};
  const tools = listSection(current, "tools", listing.tools);
  if (listing.resources === undefined && tools.resources !== undefined) return tools;
  return listSection(tools, "resources", listing.resources ?? []);
}

/** Every kind that holds `name`. A tool and a resource can both be `read_<name>`, and each is approved by itself. */
function kindsOf(record: McpServerPins, name: string): McpPinKind[] {
  return (["tools", "resources"] as const).filter(
    (kind) => own(record[kind]?.seen, name) !== undefined || own(record[kind]?.approved, name) !== undefined,
  );
}

/** `withListing` for a listing that holds no resources and says nothing about them. */
export function withTools(record: McpServerPins | undefined, tools: readonly McpListedTool[]): McpServerPins {
  return listSection(record ?? {}, "tools", tools);
}

/** The digests approved for `name`. Empty for a server that has not listed it. */
export function approvedDigests(
  record: McpServerPins | undefined,
  name: string,
): Partial<Record<McpPinKind, McpToolDigest>> {
  if (record === undefined) return {};
  return Object.fromEntries(
    kindsOf(record, name).flatMap((kind) => {
      const approved = own(record[kind]?.approved, name);
      return approved === undefined ? [] : [[kind, approved]];
    }),
  );
}

/** What `record` says about `name`, before the entry's own rules, which can only restrict it further. */
export function toolVerdict(record: McpServerPins | undefined, name: string): McpToolVerdict {
  const kinds = record === undefined ? [] : kindsOf(record, name);
  if (record === undefined || (kinds.length === 0 && record.tools === undefined)) {
    return { state: record?.initial === "ask" ? "ask" : "allow" };
  }
  if (kinds.length === 0) return { state: "off", pending: "new" };
  for (const kind of kinds) {
    const approved = own(record[kind]?.approved, name);
    if (approved === undefined) return { state: "off", pending: "new" };
    const seen = own(record[kind]?.seen, name);
    if (seen !== undefined && seen.full !== approved.full) return { state: "off", pending: "changed" };
  }
  if (record.excludeTools?.includes(name)) return { state: "off" };
  return { state: record.approveTools?.includes(name) ? "ask" : "allow" };
}

/** Approves each named tool as it was last listed, with the state given. Throws the name of one never listed. */
export function withToolStates(record: McpServerPins, states: Readonly<Record<string, McpToolState>>): McpServerPins {
  let next = record;
  const ask = new Set(record.approveTools);
  const off = new Set(record.excludeTools);
  for (const [name, state] of Object.entries(states)) {
    let listed = false;
    for (const kind of ["tools", "resources"] as const) {
      const section = next[kind];
      const seen = own(section?.seen, name);
      if (section === undefined || seen === undefined) continue;
      listed = true;
      next = {
        ...next,
        [kind]: { seen: section.seen, approved: { ...section.approved, [name]: { full: seen.full, shown: seen.shown } } },
      };
    }
    if (!listed) throw new UnlistedMcpTool(name);
    ask.delete(name);
    off.delete(name);
    if (state === "ask") ask.add(name);
    if (state === "off") off.add(name);
  }
  const { approveTools: _ask, excludeTools: _off, ...rest } = next;
  return {
    ...rest,
    ...(ask.size > 0 ? { approveTools: [...ask] } : {}),
    ...(off.size > 0 ? { excludeTools: [...off] } : {}),
  };
}

export class UnlistedMcpTool extends Error {
  constructor(readonly tool: string) {
    super(`The server has not listed a tool "${tool}"`);
    this.name = "UnlistedMcpTool";
  }
}

/** The name of an argument, header or query parameter whose value is a credential. */
const SECRET_NAME = /key|token|secret|passw|auth|credential|bearer|cookie|signature|^sig$|^pat$/i;
/** A flag whose value is the next argument. Narrower, so that `--no-auth <url>` keeps its url. */
const SECRET_FLAG = /^--?[\w.-]*(key|token|secret|password|passwd|credentials?)$/i;
/** As `SECRET_FLAG`, for the flags whose value may also be a url that names the server, which is kept. */
const AUTH_FLAG = /^--?(auth|([\w.]+-)*pat)$/i;
/** A flag whose value is a header, written `Name:value` with or without a space. */
const HEADER_FLAG = /^(-H|--header)$/;

/** A url without its userinfo and without the values of its credential parameters. */
function stableUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const name of [...url.searchParams.keys()]) {
      if (SECRET_NAME.test(name)) url.searchParams.set(name, "");
    }
    return url.href;
  } catch {
    // Written as a variable.
    return value;
  }
}

/** An argument without the credential or the version in it. */
function unversioned(arg: string, header: boolean): string {
  if (arg.startsWith("--header=")) return `--header=${unversioned(arg.slice("--header=".length), true)}`;
  // Only a header splits at a bare colon: elsewhere that is a host and its port.
  const named = (header ? /^([\w.-]+)(=|:)/ : /^([\w.-]+)(=|:\s)/).exec(arg);
  if (named && (SECRET_NAME.test(named[1]!) || AUTH_FLAG.test(named[1]!))) return `${named[1]}${named[2]!.trim()}`;
  if (/^https?:\/\//i.test(arg)) return stableUrl(arg);
  const packaged =
    /^(@?[^@\s=]+)@(?:[~^]?v?\d[\w.+-]*|latest|next|beta)$/.exec(arg) ??
    /^([\w.[\]-]+)==\d[\w.+-]*$/.exec(arg) ??
    // A container image with a registry or a namespace.
    /^((?:[\w.-]+(?::\d+)?\/)+[\w.-]+):[\w.-]+$/.exec(arg);
  return packaged ? packaged[1]! : arg;
}

/** An argument as it tells one server from another: a directory differs from checkout to checkout. */
function stableArg(arg: string, header: boolean): string | null {
  if (!/(^|=)(\/|[A-Za-z]:\\)/.test(arg)) return unversioned(arg, header);
  const file = /[^/\\=]+\.[A-Za-z0-9]+$/.exec(arg);
  return file ? file[0] : null;
}

function stableArgs(args: readonly unknown[]): unknown[] {
  const strings = args.map((arg) => String(arg));
  // Recognised token shapes first, wherever they are.
  const masked = redact({ args: strings }).args as string[];
  return masked.flatMap((arg, index) => {
    const before = masked[index - 1];
    if (before !== undefined && !arg.startsWith("-")) {
      if (SECRET_FLAG.test(before)) return [];
      if (AUTH_FLAG.test(before) && !/^https?:\/\//i.test(arg)) return [];
    }
    const stable = stableArg(arg, before !== undefined && HEADER_FLAG.test(before));
    return stable === null ? [] : [stable];
  });
}

/**
 * The key a server's record is kept under. A console server keeps it through edits. A project `.mcp.json` entry is
 * told apart by where it connects or what it runs, since projects share a Host and names. `entry` is as it is written,
 * with its variables unfilled: a rotated credential or a newer version is the same server, whose changed tools are off.
 */
export function mcpToolPinKey(name: string, entry: Record<string, unknown> | undefined, console: boolean): string {
  if (console || entry === undefined) return name;
  const endpoint =
    typeof entry.url === "string"
      ? [stableUrl(entry.url)]
      : [entry.command, ...(Array.isArray(entry.args) ? stableArgs(entry.args) : [])];
  return `${name}@${sha256Hex(canonicalJson(endpoint)).slice(0, 16)}`;
}
