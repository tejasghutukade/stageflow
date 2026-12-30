import { SecretSourceError, type SecretNamespace } from "./secretSource.js";

export const STORE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
export const MCP_SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const CURSOR_KEY_NAME = "api-key";
const MAX_SECRET_LENGTH = 8192;
export const MAX_MCP_SECRET_BYTES = 16 * 1024;

/** The names and values each namespace takes; anything else is `SECRET_INVALID_INPUT`. */
export function assertValidSecret(ns: SecretNamespace, name: string, value: string): void {
  const singleLine = value.length <= MAX_SECRET_LENGTH && !/[\r\n\0]/.test(value);
  const valid =
    ns === "mcp"
      ? MCP_SECRET_NAME.test(name) && Buffer.byteLength(value) <= MAX_MCP_SECRET_BYTES
      : (ns === "cursor" ? name === CURSOR_KEY_NAME : STORE_NAME_PATTERN.test(name)) && singleLine;
  if (value.length === 0 || !valid) throw new SecretSourceError("SECRET_INVALID_INPUT");
}
