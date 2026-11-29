import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

function readAuthObject(authPath: string): Record<string, unknown> {
  if (!existsSync(authPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore corrupt auth file
  }
  return {};
}

function writeAuthObject(authPath: string, data: Record<string, unknown>): void {
  mkdirSync(path.dirname(authPath), { recursive: true });
  writeFileSync(authPath, `${JSON.stringify(data)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(authPath, 0o600);
  } catch {
    // best-effort on non-POSIX
  }
}

export function writeProviderApiKey(
  authPath: string,
  provider: string,
  apiKey: string,
): void {
  const data = readAuthObject(authPath);
  data[provider] = { type: "api_key", key: apiKey };
  writeAuthObject(authPath, data);
}

export function removeProviderApiKey(authPath: string, provider: string): void {
  if (!existsSync(authPath)) return;
  const data = readAuthObject(authPath);
  if (!(provider in data)) return;
  delete data[provider];
  writeAuthObject(authPath, data);
}

export function readAuthKey(authPath: string, provider: string): string | undefined {
  try {
    if (!existsSync(authPath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const entry = (parsed as Record<string, unknown>)[provider];
    if (typeof entry !== "object" || entry === null) return undefined;
    const { type, key } = entry as { type?: unknown; key?: unknown };
    if (type !== "api_key" || typeof key !== "string" || key.length === 0 || key.startsWith("!")) {
      return undefined;
    }
    return key;
  } catch {
    return undefined;
  }
}
