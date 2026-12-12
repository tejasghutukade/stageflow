export type BlobKey = string & { readonly __blobKey: true };

export type BlobErrorCode = "BLOB_KEY_INVALID" | "BLOB_IO";

/** Carries a code and the key. Never carries blob content. */
export class BlobStoreError extends Error {
  readonly code: BlobErrorCode;
  readonly key: string;

  constructor(code: BlobErrorCode, key: string, options?: { cause?: unknown }) {
    super(`${code}: ${key.length > 200 ? `${key.slice(0, 200)}…` : key}`, options);
    this.name = "BlobStoreError";
    this.code = code;
    this.key = key;
  }
}

export const BLOB_KEY_MAX_BYTES = 1024;
export const BLOB_LIST_DEFAULT_LIMIT = 1000;

/**
 * Validates a blob key or prefix: relative, `/`-separated, no empty, `.` or `..`
 * segment, no backslash or NUL, at most 1024 bytes. Throws `BLOB_KEY_INVALID`.
 */
export function parseBlobKey(input: string): BlobKey {
  const valid =
    typeof input === "string" &&
    input.length > 0 &&
    Buffer.byteLength(input, "utf8") <= BLOB_KEY_MAX_BYTES &&
    !input.includes("\\") &&
    !input.includes("\0") &&
    input.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  if (!valid) throw new BlobStoreError("BLOB_KEY_INVALID", String(input));
  return input as BlobKey;
}

/** An object key is `<namespace>/<path>`: at least two segments. */
export function parseObjectKey(input: string): BlobKey {
  const key = parseBlobKey(input);
  if (!key.includes("/")) throw new BlobStoreError("BLOB_KEY_INVALID", key);
  return key;
}

export function blobKeySegments(key: BlobKey): string[] {
  return key.split("/");
}

export function keyUnderPrefix(key: string, prefix: string): boolean {
  return key === prefix || key.startsWith(`${prefix}/`);
}

export function pageKeys(
  sortedKeys: readonly BlobKey[],
  options?: { cursor?: string; limit?: number },
): { keys: BlobKey[]; cursor?: string } {
  const limit =
    options?.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
      ? options.limit
      : BLOB_LIST_DEFAULT_LIMIT;
  const after = options?.cursor;
  const rest = after === undefined ? sortedKeys : sortedKeys.filter((key) => key > after);
  const keys = rest.slice(0, limit);
  return rest.length > limit ? { keys, cursor: keys[keys.length - 1] } : { keys };
}

export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
