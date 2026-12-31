import type { ReactNode } from "react";
import { useMay, type ControlScope } from "./access";

/**
 * Disables, or with `hide` replaces, what the caller's scope does not allow. `quiet` leaves the note out, for a further
 * gate on a page that already says so. Cosmetic: the Host refuses the request.
 */
export function ScopeGate({ need, hide = false, quiet = false, children }: { need: ControlScope; hide?: boolean; quiet?: boolean; children: ReactNode }) {
  if (useMay(need)) return <>{children}</>;
  const note = quiet ? null : (
    <p role="note" className="m-0 px-5 py-2 text-[13px] text-[var(--sf-text-3)]">
      Your access here does not include this: it needs the {need} scope.
    </p>
  );
  if (hide) return note;
  return (
    <>
      {note}
      <fieldset disabled className="contents">
        {children}
      </fieldset>
    </>
  );
}
