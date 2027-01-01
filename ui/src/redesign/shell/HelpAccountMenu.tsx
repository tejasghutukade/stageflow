import { useEffect, useRef, useState } from "react";
import { LuChevronsUpDown } from "react-icons/lu";
import type { HostProfile } from "../../hostInfo";

type Links = NonNullable<HostProfile["links"]>;

const ITEMS: { key: keyof Links; label: string }[] = [
  { key: "help", label: "Help" },
  { key: "people", label: "People" },
  { key: "usage", label: "Usage" },
  { key: "apiKeys", label: "API keys" },
  { key: "signIn", label: "Sign in" },
  { key: "signOut", label: "Sign out" },
];

/** The rail header's Help and account menu: one item per link the Host gave, and with none only the mark. */
export function HelpAccountMenu({ links }: { links?: Links }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const items = ITEMS.flatMap(({ key, label }) => {
    const href = links?.[key];
    return href ? [{ key, label, href }] : [];
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointer = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  if (items.length === 0) {
    return <LuChevronsUpDown className="size-3.5 shrink-0 text-[var(--sf-text-3)]" aria-hidden="true" />;
  }

  return (
    <div ref={root} className="shrink-0">
      <button
        type="button"
        className="flex size-6 items-center justify-center rounded-md"
        aria-label="Help and account"
        title="Help and account"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <LuChevronsUpDown className="size-3.5 text-[var(--sf-text-3)]" aria-hidden="true" />
      </button>
      {open ? (
        <ul className="absolute inset-x-0 top-full z-20 m-0 mt-1 list-none rounded-lg border border-[#ffffff1a] bg-[var(--sf-raised)] p-1">
          {items.map(({ key, label, href }) => (
            <li key={key}>
              <a
                className="flex h-8 items-center rounded-md px-2.5 text-[13px] text-[var(--sf-text-2)] no-underline hover:bg-[var(--sf-active)]"
                href={href}
                rel="noopener noreferrer"
                {...(key === "help" ? { target: "_blank" } : {})}
                onClick={() => setOpen(false)}
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
