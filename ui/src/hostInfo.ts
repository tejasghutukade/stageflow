import { useEffect, useSyncExternalStore } from "react";
import { api } from "./api/client";
import { rememberSignIn } from "./redesign/signIn";

export type HostCapabilityId =
  | "provider_setup"
  | "agent_backend:claude"
  | "model_provider:cursor"
  | "browser_sessions"
  | "inbound_email"
  | "local_tool_servers"
  | "stage_sandbox"
  | "file_choice"
  | "host_settings"
  | "host_maintenance"
  | "usage_data"
  | "skill_install"
  | "channel_connections"
  | "evals"
  | "consumer_identity"
  | "a2a"
  | "public_inbound"
  | "github_polling";

export type HostCapability = {
  id: HostCapabilityId;
  available: boolean;
  reason?: "disabled_by_host" | "not_configured";
};

/** The caller's scope on this Host, and who they are when the Host knows. */
export type HostAccess = { scope: "read" | "drive" | "manage"; actor?: { id: string; name?: string } };

/** What an embedding Host says about this owner's workspace. The Host has checked every address. */
export type HostProfile = {
  workspaceName?: string;
  mcpUrl?: string;
  links?: Partial<Record<"help" | "signIn" | "signOut" | "people" | "usage" | "apiKeys", string>>;
};

export type HostInfo = {
  access?: HostAccess;
  /** Present only on a Host given a profile, even an empty one. */
  profile?: HostProfile;
  hosted: boolean;
  managed: boolean;
  publicUrl: string | null;
  publicChatUrl: string | null;
  /** What the Host offers. Empty until the Host answers. */
  capabilities: HostCapability[];
  /** False until `/api/host-info` has answered or failed; set by the console, not the Host. */
  loaded?: boolean;
};

/** Whether the Host offers a capability, or null until its answer is in: wait for it before calling a route the Host may refuse. */
export function capabilityKnown(info: Pick<HostInfo, "capabilities" | "loaded">, id: HostCapabilityId): boolean | null {
  return info.loaded === true ? capabilityAvailable(info, id) : null;
}

/** False only when the Host reports the capability as off. An unreported id counts as on, as it does locally. */
export function capabilityAvailable(info: Pick<HostInfo, "capabilities">, id: HostCapabilityId): boolean {
  return info.capabilities.find((c) => c.id === id)?.available ?? true;
}

/** True only when the Host operator switched it off: a Host that is not set up for it keeps its screens, which say so. */
export function disabledByHost(info: Pick<HostInfo, "capabilities">, id: HostCapabilityId): boolean {
  return info.capabilities.some((c) => c.id === id && c.reason === "disabled_by_host");
}

/** `sandbox_origin` from `GET /api/health`. A non-empty string is the shell origin. Null, absent, and non-strings mean the listener is off. */
export function parseSandboxOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > 200 || /\s/.test(value)) return null;
  return value;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

function strictLoopbackSandboxOrigin(value: string): string | null {
  if (value.length === 0 || value.length > 200 || /\s/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return null;
  if (url.port === "") return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://${hostname}:${port}`;
}

function publicSandboxOrigin(value: string): string | null {
  if (value.length === 0 || value.length > 200 || /\s/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  const hostname = url.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(hostname)) return null;
  const port = url.port;
  return port === "" || port === "443" ? `https://${hostname}` : `https://${hostname}:${port}`;
}

function advertisedSandboxOrigin(value: string): string | null {
  return strictLoopbackSandboxOrigin(value) ?? publicSandboxOrigin(value);
}

function isIpv6Hostname(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return bare.includes(":");
}

/**
 * Pick the shell origin whose hostname is not the page's.
 * A console on `localhost` uses `http://127.0.0.1:<port>`; a console on `127.0.0.1` uses `http://localhost:<port>`.
 * Invalid entries are ignored. An empty list, or a list with no differing host, falls back to `sandboxOrigin`.
 * An IPv6 page hostname returns null.
 */
export function chooseSandboxOrigin(sandboxOrigin: unknown, sandboxOrigins: unknown, locationHostname: string): string | null {
  if (isIpv6Hostname(locationHostname)) return null;
  const pageHost = locationHostname.trim().toLowerCase().replace(/\.$/, "");
  const pageIsLoopback = LOOPBACK_HOSTS.has(pageHost);
  const list = Array.isArray(sandboxOrigins) ? sandboxOrigins : [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const origin = advertisedSandboxOrigin(entry);
    if (!origin) continue;
    const host = new URL(origin).hostname.toLowerCase();
    if (!pageIsLoopback && LOOPBACK_HOSTS.has(host)) continue;
    if (host !== pageHost) return origin;
  }
  if (!pageIsLoopback) return null;
  return typeof sandboxOrigin === "string" ? strictLoopbackSandboxOrigin(sandboxOrigin) : null;
}

const EMPTY: HostInfo = { hosted: false, managed: false, publicUrl: null, publicChatUrl: null, capabilities: [] };

let current: HostInfo = EMPTY;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: HostInfo): void {
  current = next;
  for (const listener of listeners) listener();
}

function load(): void {
  if (loading) return;
  loading = api<HostInfo>("/api/host-info")
    .then((info) => {
      rememberSignIn({ ...EMPTY, ...info });
      publish({ ...EMPTY, ...info, capabilities: Array.isArray(info.capabilities) ? info.capabilities : [], loaded: true });
    })
    .catch(() => {
      loading = null;
      publish({ ...current, loaded: true });
    });
}

/** The Host's answer once `/api/host-info` has been asked (an empty answer if it failed), for code outside React. */
export function loadHostInfo(): Promise<HostInfo> {
  load();
  return (loading ?? Promise.resolve()).then(() => current);
}

export function getHostInfo(): HostInfo {
  return current;
}

export function setHostInfoForTests(info: HostInfo | null): void {
  loading = info ? Promise.resolve() : null;
  publish(info ? { ...info, loaded: info.loaded ?? true } : EMPTY);
}

/** What the Host says its public addresses are. Until it answers, the browser's own address is what the console shows. */
export function useHostInfo(): HostInfo {
  useEffect(load, []);
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getHostInfo,
    getHostInfo,
  );
}

/** Console pages that go with a capability, by nav item id and route name. */
const PAGE_CAPABILITIES: Readonly<Record<string, HostCapabilityId>> = {
  connections: "channel_connections",
  connection: "channel_connections",
  identity: "consumer_identity",
  a2a: "a2a",
  evals: "evals",
  "evals-new": "evals",
  evalNew: "evals",
  evalDetail: "evals",
  evalEdit: "evals",
  evalRun: "evals",
  evalCase: "evals",
  evalCompare: "evals",
  datasets: "evals",
  datasetDetail: "evals",
};

/** The capability whose absence takes `page` out of the console, if it is off. */
export function pageOff(info: Pick<HostInfo, "capabilities">, page: string): HostCapabilityId | undefined {
  const id = PAGE_CAPABILITIES[page];
  return id !== undefined && !capabilityAvailable(info, id) ? id : undefined;
}

export function useCapability(id: HostCapabilityId): boolean {
  return capabilityAvailable(useHostInfo(), id);
}

/** Slot counts go with `host_settings`, and `/api/health` stops reporting them with `host_maintenance` off. */
export function useSlotsShown(): boolean {
  const info = useHostInfo();
  return capabilityAvailable(info, "host_settings") && capabilityAvailable(info, "host_maintenance");
}

/** Origin for the console, API and MCP. */
export function consoleOrigin(info: HostInfo, browserOrigin: string): string {
  return info.publicUrl ?? browserOrigin;
}

/** Origin for public web chat pages and their sign-in callbacks. */
export function chatOrigin(info: HostInfo, browserOrigin: string): string {
  return info.publicChatUrl ?? info.publicUrl ?? browserOrigin;
}
