/** The named variable is never set, so the adapter always turns this into a plain `$`. */
const LITERAL_DOLLAR = "${STAGEFLOW_MCP_LITERAL_DOLLAR:-$}";

function literalText(text: string): string {
  return text.replace(/\$(?=\{\w+:-[^}]*\})/g, () => LITERAL_DOLLAR);
}

/**
 * Keeps pi-mcp-adapter from expanding `${NAME:-default}` in values the catalog resolver has already filled in.
 * Since 7.0 the adapter reads NAME from the Host's environment for that form, past STAGEFLOW_MCP_ENV_ALLOW.
 * The server receives the text as written. A `!command` value runs as is and is not expanded, so it is left alone;
 * in `args` a leading `!` has no meaning.
 */
export function literalMcpValues<T>(value: T, key?: string): T {
  if (typeof value === "string") {
    const isCommand = key !== "args" && value.startsWith("!") && !value.startsWith("!!");
    return (isCommand ? value : literalText(value)) as T;
  }
  if (Array.isArray(value)) return value.map((item) => literalMcpValues(item, key)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, literalMcpValues(item, name)])) as T;
  }
  return value;
}
