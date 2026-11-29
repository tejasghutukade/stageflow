import { useState } from "react";
import { LuCheck, LuCopy } from "react-icons/lu";

const MONO = "font-['Geist_Mono',monospace]";

export type UpdateCommandRow = {
  id: string;
  text: string;
  copyable?: boolean;
};

function CopyableCommand({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="flex flex-wrap items-start gap-2 rounded-lg border border-[var(--sf-hairline)] bg-[var(--sf-raised)] px-3 py-2.5">
      <code
        className={`${MONO} min-w-0 flex-1 whitespace-pre-wrap break-all text-xs text-[var(--sf-text-1)]`}
      >
        {text}
      </code>
      <button
        type="button"
        onClick={() => void copy()}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--sf-hairline-strong)] bg-[var(--sf-panel)] px-2 text-xs text-[var(--sf-text-1)]"
        data-testid="update-command-copy"
      >
        {copied ? <LuCheck className="size-3.5" aria-hidden /> : <LuCopy className="size-3.5" aria-hidden />}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function UpdateCommandList({ commands }: { commands: UpdateCommandRow[] }) {
  if (commands.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="update-command-list">
      {commands.map((command) =>
        command.copyable === false ? (
          <p key={command.id} className="text-xs leading-[1.45] text-[var(--sf-text-2)]">
            {command.text}
          </p>
        ) : (
          <CopyableCommand key={command.id} text={command.text} />
        ),
      )}
    </div>
  );
}