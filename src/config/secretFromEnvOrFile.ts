import { readFileSync } from "node:fs";

export type SecretFromEnvErrorKind = "conflict" | "unreadable";

export class SecretFromEnvError extends Error {
  readonly code = "config_invalid";
  readonly kind?: SecretFromEnvErrorKind;
  constructor(message: string, kind?: SecretFromEnvErrorKind) {
    super(message);
    this.name = "SecretFromEnvError";
    this.kind = kind;
  }
}

/**
 * Read a secret from `NAME` or `NAME_FILE`. Both set → error.
 * File values trim exactly one trailing newline (`\n` or `\r\n`).
 */
export function readSecretFromEnvOrFile(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const fileKey = `${name}_FILE`;
  const plain = env[name];
  const filePath = env[fileKey];
  const hasPlain = plain !== undefined && plain.length > 0;
  const hasFile = filePath !== undefined && filePath.length > 0;
  if (hasPlain && hasFile) {
    throw new SecretFromEnvError(
      `Set only one of ${name} or ${fileKey}, not both`,
      "conflict",
    );
  }
  if (hasFile) {
    try {
      return readFileSync(filePath!, "utf8").replace(/\r?\n$/, "");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new SecretFromEnvError(
        `Failed to read ${fileKey}=${filePath}: ${detail}`,
        "unreadable",
      );
    }
  }
  if (hasPlain) return plain;
  return undefined;
}