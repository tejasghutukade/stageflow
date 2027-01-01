import { useEffect, useState } from "react";
import {
  acknowledgeControlToken,
  setControlToken,
  subscribeControlTokenRequired,
  verifyControlToken,
  wasControlTokenRequired,
} from "../api/controlToken";
import { useHostInfo } from "../hostInfo";
import { rememberedSignIn, signInAddress, signInLink } from "./signIn";

/** `GET /api/auth-hint`. `source` says the token is not in a file: `env` is STAGEFLOW_CONTROL_TOKEN, `operator` is one the embedder gave the Host. */
export type AuthHint = { tokenFile: string | null; source?: "env" | "operator" };

export const ASK_OPERATOR_TEXT = "Ask the operator of this Host for its control token.";

const IF_YOU_STARTED_IT =
  "If you started this Host yourself, the token is in the `control-token` file in its data directory (`~/.stageflow` by default, `/data` in Docker). In Docker, run `docker exec <container> cat /data/control-token`.";

const textClass = "font-sans text-xs text-[var(--sf-text-3)]";

export function ControlTokenInstructions({ hint }: { hint: AuthHint | null }) {
  if (hint?.tokenFile) {
    return (
      <>
        <p className={textClass}>This Host rejected the request. The token is in this file. It stays in this browser.</p>
        <p className="font-['Geist_Mono',monospace] text-[12px] text-[var(--sf-text-2)]">cat {hint.tokenFile}</p>
      </>
    );
  }
  if (hint?.source === "env" || hint?.source === "operator") {
    return (
      <p className={textClass}>
        This Host rejected the request. {ASK_OPERATOR_TEXT}{" "}
        {hint.source === "env" ? "They set it in STAGEFLOW_CONTROL_TOKEN. " : ""}It stays in this browser.
      </p>
    );
  }
  return (
    <>
      <p className={textClass}>This Host rejected the request. {ASK_OPERATOR_TEXT} It stays in this browser.</p>
      <p className={textClass}>{IF_YOU_STARTED_IT}</p>
    </>
  );
}

const overlayClass = "fixed inset-0 z-[80] flex items-center justify-center bg-[#0c0d0fcc] p-6";
const panelClass = "flex w-full max-w-md flex-col gap-3 rounded-xl border border-[#ffffff12] bg-[var(--sf-panel)] p-4";
const titleClass = "font-sans text-[15px] font-semibold text-[var(--sf-text-1)]";
const actionClass =
  "h-8 self-start rounded-lg bg-[#ecedee] px-3 font-sans text-[13px] font-medium text-[#0c0d0f] disabled:opacity-60";

function SignedOut({ link }: { link: string }) {
  return (
    <div className={overlayClass}>
      <div className={panelClass} role="alertdialog" aria-modal="true" aria-labelledby="sf-signed-out">
        <h2 id="sf-signed-out" className={titleClass}>
          You're signed out
        </h2>
        <p className={textClass}>Sign in again to come back to this page.</p>
        <button
          type="button"
          autoFocus
          className={actionClass}
          onClick={() => window.location.assign(signInAddress(link, window.location))}
        >
          Sign in
        </button>
      </div>
    </div>
  );
}

export function ControlTokenGate() {
  const [open, setOpen] = useState(wasControlTokenRequired);
  const [token, setToken] = useState("");
  const [hint, setHint] = useState<AuthHint | null>(null);
  const [storedRejected, setStoredRejected] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const info = useHostInfo();
  // Wait for the Host's answer, so the token prompt never flashes at someone who has no token.
  const ready = open && info.loaded === true;
  const signIn = ready ? (signInLink(info) ?? rememberedSignIn()) : null;

  // Every 401 from any request lands here, and several arrive after the gate is already open. Opening is
  // idempotent: it never touches the draft or the message on screen. Only the first 401 sees the stored
  // token (it clears it), so a later one must not turn the "saved token rejected" notice off.
  const openGate = (hadStoredToken: boolean) => {
    setStoredRejected((current) => current || hadStoredToken);
    setOpen(true);
  };

  useEffect(() => {
    if (wasControlTokenRequired()) openGate(false);
    return subscribeControlTokenRequired(openGate);
  }, []);

  useEffect(() => {
    if (!ready || signIn) return;
    let cancelled = false;
    void fetch("/api/auth-hint")
      .then((res) => (res.ok ? res.json() : null))
      .then((body: unknown) => {
        if (cancelled) return;
        const tokenFile =
          body !== null &&
          typeof body === "object" &&
          "tokenFile" in body &&
          typeof (body as { tokenFile?: unknown }).tokenFile === "string"
            ? (body as { tokenFile: string }).tokenFile
            : null;
        const rawSource = body !== null && typeof body === "object" ? (body as { source?: unknown }).source : undefined;
        const source = rawSource === "env" || rawSource === "operator" ? rawSource : undefined;
        setHint(source ? { tokenFile, source } : { tokenFile });
      })
      .catch(() => {
        if (!cancelled) setHint(null);
      });
    return () => {
      cancelled = true;
    };
  }, [ready, signIn]);

  if (!ready) return null;
  if (signIn) return <SignedOut link={signIn} />;

  return (
    <div className={overlayClass}>
      <form
        className={panelClass}
        onSubmit={(event) => {
          event.preventDefault();
          if (submitting) return;
          const trimmed = token.trim();
          if (trimmed.length === 0) {
            setError("Paste the Host's control token.");
            return;
          }
          setError("");
          setSubmitting(true);
          void verifyControlToken(trimmed).then((result) => {
            if (result === "rejected") {
              setError("That token was rejected by the Host.");
              setSubmitting(false);
              return;
            }
            if (result === "unreachable") {
              setError("Could not reach the Host. Check that sf ui is running.");
              setSubmitting(false);
              return;
            }
            setControlToken(trimmed);
            acknowledgeControlToken();
            window.location.reload();
          });
        }}
      >
        <h2 className={titleClass}>
          Control token
        </h2>
        <ControlTokenInstructions hint={hint} />
        {storedRejected ? (
          <p className="font-sans text-xs text-[var(--sf-warn,#e8a838)]">
            The token saved in this browser was rejected. Paste the current token from the Host.
          </p>
        ) : null}
        {error ? (
          <p className="font-sans text-xs text-[var(--sf-danger,#f87171)]" role="alert">
            {error}
          </p>
        ) : null}
        <input
          type="password"
          autoComplete="off"
          autoFocus
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
            if (error) setError("");
          }}
          placeholder="STAGEFLOW_CONTROL_TOKEN"
          className="h-8 rounded-lg border border-[#ffffff1a] bg-[var(--sf-raised)] px-2.5 font-['Geist_Mono',monospace] text-[13px] text-[var(--sf-text-1)] outline-none"
        />
        <button
          type="submit"
          disabled={submitting}
          className={actionClass}
        >
          {submitting ? "Checking…" : "Save and reload"}
        </button>
      </form>
    </div>
  );
}
