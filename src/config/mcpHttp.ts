/** Plain HTTP to a remote MCP server that has headers of its own. */

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 3;
const SIGN_IN_CHECK_TIMEOUT_MS = 10_000;

/**
 * `fetch` that adds `headers` to requests for the origin of `serverUrl` and no other. Redirects are followed only
 * within that origin, so they never carry a header elsewhere. A header the request already has is kept, and
 * `Authorization` is never taken from `headers`.
 */
export function originHeaderFetch(
  serverUrl: string,
  headers: Readonly<Record<string, string>>,
  base: Fetch = fetch,
): Fetch {
  const origin = new URL(serverUrl).origin;
  return async (input, init) => {
    const url = new URL(input);
    if (url.origin !== origin) return base(input, init);
    const sent = new Headers(init?.headers);
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() !== "authorization" && !sent.has(name)) sent.set(name, value);
    }
    return followSameOrigin(base, url, { ...init, headers: sent });
  };
}

/** Sends the request, following redirects only within the origin of `start`. */
export async function followSameOrigin(base: Fetch, start: URL, init: RequestInit): Promise<Response> {
  let url = start;
  for (let hop = 0; ; hop += 1) {
    const response = await base(url, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    const repeatable = response.status === 307 || response.status === 308 || (init.method ?? "GET") === "GET";
    if (hop === MAX_REDIRECTS || location === null || response.status < 300 || response.status >= 400 || !repeatable) {
      return response;
    }
    const next = new URL(location, url);
    if (next.origin !== start.origin) return response;
    await response.body?.cancel();
    url = next;
  }
}

/** Statuses that refuse or fail the request without saying whether a sign-in would help. */
function saysNothingAboutSignIn(status: number): boolean {
  return (status >= 300 && status < 400) || status === 403 || status === 408 || status === 429 || status >= 500;
}

/**
 * Whether the server refuses an MCP `initialize` that carries the entry's headers and no sign-in. Undefined when it
 * gave no answer to go by.
 */
export async function mcpServerAsksForSignIn(
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<boolean | undefined> {
  try {
    const response = await originHeaderFetch(url, headers)(url, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stageflow", version: "0.0.0" } },
      }),
      signal: AbortSignal.timeout(SIGN_IN_CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (saysNothingAboutSignIn(response.status)) return undefined;
    return response.status === 401;
  } catch {
    return undefined;
  }
}
