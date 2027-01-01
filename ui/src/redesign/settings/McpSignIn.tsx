import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import { projectMcpApi, type ProjectMcpApi } from "./mcpApi";
import { pollOAuthSignIn } from "./mcpSession";

const INPUT =
  "h-8 w-full rounded-lg border border-[#ffffff1a] bg-[var(--sf-raised)] px-2.5 font-['Geist_Mono',monospace] text-[13px] text-[var(--sf-text-1)] outline-none focus:border-[#ffffff40]";
const BTN =
  "flex h-8 items-center rounded-lg border border-[#ffffff1a] bg-[var(--sf-raised)] px-3 font-sans text-[13px] font-medium text-[var(--sf-text-1)] disabled:opacity-60";
const LABEL = "font-sans text-xs text-[var(--sf-text-3)]";

const SECRET_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

type SignInApi = Pick<ProjectMcpApi, "oauthStart" | "oauthComplete" | "oauthStatus" | "getServer" | "save" | "setSecret">;

/** Saves a client the user registered with the provider into a console server. */
export async function saveSignInClient(api: SignInApi, name: string, clientId: string, clientSecret: string): Promise<void> {
  const { config } = await api.getServer(name);
  // A value read back masked would be saved as the mask.
  if (JSON.stringify(config).includes("••••")) {
    throw new Error("This server has a value written straight into its file. Use Edit to enter it again, with the client id.");
  }
  const oauth = config.oauth || {};
  const ref = oauth.clientSecret === undefined ? undefined : SECRET_REF.exec(oauth.clientSecret)?.[1];
  const secret = ref !== undefined ? oauth.clientSecret : clientSecret || undefined;
  await api.save(name, { ...config, oauth: { ...oauth, clientId, ...(secret !== undefined ? { clientSecret: secret } : {}) } });
  if (ref !== undefined && clientSecret) await api.setSecret(ref, clientSecret);
}

const isLoopback = (authorizationUrl: string): boolean => {
  try {
    const redirect = new URL(authorizationUrl).searchParams.get("redirect_uri");
    return redirect === null || ["localhost", "127.0.0.1", "[::1]"].includes(new URL(redirect).hostname);
  } catch {
    return true;
  }
};

/**
 * Sign-in for a server that asks for OAuth. The Host starts the flow and returns a link; the user
 * approves in their own browser and, when that browser cannot reach the Host's callback (Docker,
 * a remote machine), pastes the address it ended on. On a local Host the callback completes the
 * flow by itself, so the dialog also polls (for up to five minutes, and only while it is mounted).
 */
export function McpSignIn({
  name,
  origin = "console",
  onDone,
  onCancel,
  api = projectMcpApi,
}: {
  name: string;
  /** A server from `.mcp.json` cannot be read back or saved here. */
  origin?: "project" | "console";
  onDone: () => void;
  onCancel: () => void;
  api?: SignInApi;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsClient, setNeedsClient] = useState<{ message: string; returnAddress?: string } | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [attempt, setAttempt] = useState(0);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const live = useRef(true);
  const finished = useRef(false);
  // The poll, the paste path and a re-render can all see "signed in"; only the first reports it.
  const done = () => {
    if (finished.current || !live.current) return;
    finished.current = true;
    onDoneRef.current();
  };

  useEffect(() => {
    live.current = true;
    finished.current = false;
    return () => {
      live.current = false;
    };
  }, [name]);

  useEffect(() => {
    let current = true;
    setUrl(null);
    setError(null);
    setNeedsClient(null);
    api.oauthStart(name).then(
      (res) => current && setUrl(res.authorizationUrl),
      (err) => {
        if (!current) return;
        if (err instanceof ApiError && err.code === "client_required") {
          setNeedsClient({ message: err.message, returnAddress: err.returnAddress });
        } else setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, attempt]);

  useEffect(() => {
    if (!url) return;
    return pollOAuthSignIn({
      api,
      name,
      onSignedIn: done,
      onTimeout: () => setError("Timed out waiting for sign-in. Finish it with the pasted address, or cancel and start again."),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, url]);

  const finish = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.oauthComplete(name, pasted.trim());
      if (res.status === "authenticated") done();
      else setError("Sign-in did not complete. Start again.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const saveClient = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveSignInClient(api, name, clientId.trim(), clientSecret);
      if (live.current) setAttempt((n) => n + 1);
    } catch (err) {
      if (live.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5 border-t border-t-[#ffffff12] bg-[var(--sf-raised)] px-3.5 py-3">
      <span className="font-sans text-[13px] font-medium text-[var(--sf-text-1)]">Sign in to {name}</span>
      {!url && !error && !needsClient ? <span className={LABEL}>Starting sign-in…</span> : null}
      {needsClient ? (
        <>
          <span className={LABEL}>{needsClient.message}</span>
          {needsClient.returnAddress ? (
            <div className="flex items-center gap-2">
              <span className={LABEL}>Return address: {needsClient.returnAddress}</span>
              <button type="button" className={BTN} onClick={() => void navigator.clipboard?.writeText(needsClient.returnAddress!)}>
                Copy address
              </button>
            </div>
          ) : null}
          {origin === "project" ? (
            <span className={LABEL}>
              This server is defined in .mcp.json: add oauth.clientId (and oauth.clientSecret) to its entry there, then
              choose Sign in again.
            </span>
          ) : (
            <>
              <input className={INPUT} autoComplete="off" aria-label="Client id" placeholder="Client id" value={clientId} onChange={(e) => setClientId(e.target.value)} />
              <input type="password" className={INPUT} autoComplete="off" aria-label="Client secret" placeholder="Client secret (if the app has one)" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
              <button type="button" className={`${BTN} w-fit`} disabled={busy || !clientId.trim()} onClick={() => void saveClient()}>
                Save and sign in
              </button>
            </>
          )}
        </>
      ) : null}
      {url ? (
        <>
          <span className={LABEL}>1. Open the sign-in page and approve access.</span>
          <div className="flex gap-2">
            <button type="button" className={BTN} onClick={() => window.open(url, "_blank", "noopener")}>
              Open sign-in page
            </button>
            <button type="button" className={BTN} onClick={() => void navigator.clipboard?.writeText(url)}>
              Copy link
            </button>
          </div>
          <span className={LABEL}>
            {isLoopback(url)
              ? "2. Your browser may then show a page that cannot be reached (it points at localhost). That is expected: copy the full address from the address bar and paste it here."
              : "2. Your browser then goes to this Host's return address. If sign-in does not finish by itself, copy the full address from the address bar and paste it here."}
          </span>
          <input
            className={INPUT}
            aria-label="Address your browser ended on"
            placeholder={isLoopback(url) ? "http://localhost:…/callback?code=…&state=…" : "https://…?code=…&state=…"}
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
          />
        </>
      ) : null}
      {error ? (
        <p className="font-sans text-[13px] text-[var(--sf-fail)]" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <button type="button" className={BTN} disabled={!url || busy || !pasted.trim()} onClick={() => void finish()}>
          {busy ? "Finishing…" : "Finish sign-in"}
        </button>
        <button type="button" className={BTN} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
