/**
 * Removes MCP servers' credentials from their tool results before the model, the transcript, the log or a spill file
 * gets them.
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { hasStoredMcpSignIn, readMcpGrantTokens } from "../config/mcpOAuth.js";
import { readMcpSecrets } from "../config/mcpHostCatalog.js";
import { mcpResultSecretValues, scrubText } from "../config/mcpRedaction.js";
import type { ResolvedMcpServers } from "../config/resolveStageMcpServers.js";
import { runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { readAdapterSpill, rewriteAdapterSpill } from "./adapterSpill.js";

const WITHHELD = "[Tool output withheld: it could not be checked for the server's credentials.]";

/**
 * The secrets of a session's servers. Sign-in tokens are read on every call, since they are refreshed under a running
 * session; earlier ones are kept, so a result that holds a replaced token is still stripped.
 */
export function mcpSessionSecrets(
  servers: ResolvedMcpServers,
  owner: OwnerScope,
  sent: ReadonlySet<string> = new Set(),
): () => Promise<string[]> {
  const seen = new Set<string>();
  return () =>
    runWithOwner(owner, async () => {
      const stored = Object.values(await readMcpSecrets());
      for (const [name, entry] of Object.entries(servers)) {
        for (const value of mcpResultSecretValues(entry, stored)) seen.add(value);
        if (typeof entry.url !== "string" || !(await hasStoredMcpSignIn(name, entry.url))) continue;
        const tokens = await readMcpGrantTokens(name, entry.url);
        for (const token of [tokens?.accessToken, tokens?.refreshToken]) if (token) seen.add(token);
      }
      for (const value of sent) seen.add(value);
      return [...seen];
    });
}

function scrubValue<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return scrubText(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, secrets)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [scrubText(key, secrets), scrubValue(item, secrets)]),
  ) as T;
}

/** What the adapter adds after the preview of a result it cut. */
const CUT_NOTICE = "\n\n[MCP text output truncated:";

/** The adapter cuts between lines, so a secret of several lines can be left without its last ones. */
function stripCutSecret(text: string, secrets: readonly string[]): string {
  const at = text.lastIndexOf(CUT_NOTICE);
  const preview = at === -1 ? text : text.slice(0, at);
  for (const secret of secrets) {
    for (let end = secret.lastIndexOf("\n"); end > 0; end = secret.lastIndexOf("\n", end - 1)) {
      if (preview.endsWith(secret.slice(0, end))) {
        return `${preview.slice(0, -end)}[redacted]${text.slice(preview.length)}`;
      }
    }
  }
  return text;
}

/** The adapter writes an oversized result to a temp file before any extension runs: rewrite that file too. */
async function scrubAdapterFile(text: string, details: unknown, secrets: readonly string[]): Promise<void> {
  const spill = await readAdapterSpill(text, details);
  if (spill.kind === "full") await rewriteAdapterSpill(spill.sourcePath, scrubText(spill.text, secrets));
}

export function createMcpResultStripExtension(options: {
  isMcpTool: (toolName: string) => boolean;
  secrets: () => Promise<string[]>;
}): ExtensionFactory {
  return (pi) => {
    // Read before the call as well, for the token the call is made with.
    pi.on("tool_call", async (event) => {
      if (options.isMcpTool(event.toolName)) await options.secrets().catch(() => undefined);
      return undefined;
    });

    pi.on("tool_result", async (event) => {
      if (!options.isMcpTool(event.toolName)) return undefined;
      try {
        const secrets = await options.secrets();
        if (secrets.length === 0) return undefined;
        const text = event.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
        await scrubAdapterFile(text, event.details, secrets);
        const cut = (event.details as { outputGuard?: { truncated?: boolean } } | undefined)?.outputGuard?.truncated;
        const content = scrubValue(event.content, secrets);
        return {
          content: cut
            ? content.map((block) => (block.type === "text" ? { ...block, text: stripCutSecret(block.text, secrets) } : block))
            : content,
          details: scrubValue(event.details, secrets),
          ...(event.structuredContent !== undefined
            ? { structuredContent: scrubValue(event.structuredContent, secrets) }
            : {}),
        };
      } catch {
        // Pi passes the result on unchanged when a handler throws, so this one does not.
        return { content: [{ type: "text" as const, text: WITHHELD }], details: {}, isError: true };
      }
    });
  };
}
