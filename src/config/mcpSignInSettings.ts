import { LOOPBACK_HOSTS } from "./mcpSignIns/shared.js";

/** What a Host says about itself to the providers of MCP sign-ins. Both are optional. */
export type McpSignInSettings = {
  /** Where sign-ins return, in place of this computer's loopback address. */
  returnAddress?: string;
  /** A client id metadata document to present as the client id to a server that takes one. */
  clientMetadataUrl?: string;
};

export const MCP_RETURN_ADDRESS_ENV = "STAGEFLOW_MCP_RETURN_ADDRESS";
export const MCP_CLIENT_METADATA_URL_ENV = "STAGEFLOW_MCP_CLIENT_METADATA_URL";

export const MCP_SIGN_IN_SETTINGS_CONFLICT =
  "another Host in this process has different MCP sign-in settings; close it first";

function parsed(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not an address`);
  }
  if (url.username || url.password || url.hash) throw new Error(`${what} must carry no credentials or fragment`);
  return url;
}

/** Each option, or else its environment variable. A value that cannot work stops the Host from starting. */
export function readMcpSignInSettings(env: NodeJS.ProcessEnv, options: McpSignInSettings = {}): McpSignInSettings {
  const returnAddress = (options.returnAddress ?? env[MCP_RETURN_ADDRESS_ENV] ?? "").trim();
  const clientMetadataUrl = (options.clientMetadataUrl ?? env[MCP_CLIENT_METADATA_URL_ENV] ?? "").trim();
  if (returnAddress !== "") {
    const what = `The MCP sign-in return address (${MCP_RETURN_ADDRESS_ENV})`;
    const url = parsed(returnAddress, what);
    if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && url.port))) {
      throw new Error(`${what} must be an https:// address, or an http:// loopback address with a port`);
    }
  }
  if (clientMetadataUrl !== "") {
    const what = `The MCP client id metadata address (${MCP_CLIENT_METADATA_URL_ENV})`;
    const url = parsed(clientMetadataUrl, what);
    if (url.protocol !== "https:" || url.pathname === "/") throw new Error(`${what} must be an https:// address with a path`);
  }
  return {
    ...(returnAddress !== "" ? { returnAddress } : {}),
    ...(clientMetadataUrl !== "" ? { clientMetadataUrl } : {}),
  };
}

let current: McpSignInSettings = {};
let holders = 0;

/** Claims the settings for one Host. Returns the release, which is safe to call more than once. */
export function claimMcpSignInSettings(settings: McpSignInSettings): () => void {
  if (holders > 0 && (current.returnAddress !== settings.returnAddress || current.clientMetadataUrl !== settings.clientMetadataUrl)) {
    throw new Error(MCP_SIGN_IN_SETTINGS_CONFLICT);
  }
  current = { ...settings };
  holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders === 0) current = {};
  };
}

export function mcpSignInSettings(): Readonly<McpSignInSettings> {
  return current;
}

/**
 * An entry's `oauth` with the Host's settings where the entry says nothing. A pre-registered client keeps its own id,
 * so it gets no metadata document, and a client credentials grant has no return address.
 */
export function withHostSignInSettings(oauth: unknown): unknown {
  const { returnAddress, clientMetadataUrl } = current;
  if (oauth === false || (returnAddress === undefined && clientMetadataUrl === undefined)) return oauth;
  const own = (oauth ?? {}) as Record<string, unknown>;
  if (own.grantType === "client_credentials") return oauth;
  return {
    ...own,
    ...(returnAddress !== undefined && own.redirectUri === undefined ? { redirectUri: returnAddress } : {}),
    ...(clientMetadataUrl !== undefined && own.clientMetadataUrl === undefined &&
      own.clientId === undefined && own.clientSecret === undefined
      ? { clientMetadataUrl }
      : {}),
  };
}
