import { useEffect, useState } from "react";
import type { McpToolInfo, McpToolState } from "../../api";
import { projectMcpApi, type ProjectMcpApi } from "./mcpApi";

const STATES: readonly { value: McpToolState; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask" },
  { value: "off", label: "Off" },
];
const BTN =
  "flex h-7 items-center rounded-lg border px-2.5 font-sans text-xs font-medium text-[var(--sf-text-1)] disabled:opacity-60";

/** One server's tools, each Allow, Ask or Off. `version` changes when the list may have. */
export function McpTools({
  name,
  version,
  onSaved,
  api = projectMcpApi,
}: {
  name: string;
  version?: string;
  onSaved?: () => void;
  api?: Pick<ProjectMcpApi, "tools" | "setTools">;
}) {
  const [tools, setTools] = useState<McpToolInfo[] | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.tools(name).then(
      (res) => current && setTools(res.tools),
      (err) => current && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      current = false;
    };
  }, [api, name, version]);

  const save = async (states: Record<string, McpToolState>) => {
    setBusy(true);
    setError(null);
    try {
      setTools((await api.setTools(name, states)).tools);
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const settable = (tools ?? []).filter((tool) => tool.tool !== undefined);

  return (
    <div className="flex flex-col gap-2 border-t border-t-[#ffffff12] px-3.5 py-3" role="group" aria-label={`Tools of ${name}`}>
      {error ? <p className="font-sans text-[13px] text-[var(--sf-fail)]">{error}</p> : null}
      {tools === undefined ? (
        <p className="font-sans text-[13px] text-[var(--sf-text-3)]">Loading tools…</p>
      ) : tools === null || tools.length === 0 ? (
        <p className="font-sans text-[13px] text-[var(--sf-text-3)]">No tools listed yet. Check the server first.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-sans text-xs text-[var(--sf-text-2)]">
              Pipeline stages run Allow tools only. Agents ask before an Ask tool.
            </p>
            {settable.length > 0 ? (
              <button
                type="button"
                className={`${BTN} border-[#ffffff1a] bg-[var(--sf-raised)]`}
                disabled={busy}
                onClick={() => void save(Object.fromEntries(settable.map((tool) => [tool.tool!, "allow" as const])))}
              >
                Allow all
              </button>
            ) : null}
          </div>
          {tools.map((tool) => (
            <div key={tool.tool ?? tool.name} className="flex flex-wrap items-center gap-3">
              <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
                <span className="break-all font-['Geist_Mono',monospace] text-[13px] text-[var(--sf-text-1)]">{tool.name}</span>
                {tool.description ? (
                  <span className="line-clamp-3 font-sans text-xs text-[var(--sf-text-3)]" title={tool.description}>
                    {tool.description}
                  </span>
                ) : null}
                {tool.needsApproval ? (
                  <span className="font-sans text-xs text-[var(--sf-fail)]">
                    Needs approval: {tool.needsApproval === "new" ? "new tool" : "changed since approved"}
                  </span>
                ) : null}
                {tool.heldByConfig ? (
                  <span className="font-sans text-xs text-[var(--sf-text-3)]">Held by the server's tool rules</span>
                ) : null}
              </span>
              {tool.tool !== undefined ? (
                <span className="flex shrink-0 gap-1">
                  {STATES.map(({ value, label }) => {
                    const on = tool.needsApproval === undefined && tool.state === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        className={`${BTN} ${on ? "border-[#ffffff80] bg-[var(--sf-raised)]" : "border-[#ffffff1a]"}`}
                        aria-pressed={on}
                        aria-label={`${label} ${tool.name}`}
                        disabled={busy}
                        onClick={() => void save({ [tool.tool!]: value })}
                      >
                        {label}
                      </button>
                    );
                  })}
                </span>
              ) : null}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
