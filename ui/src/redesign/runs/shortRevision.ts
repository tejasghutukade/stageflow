/** First 12 hex characters of a catalog revision hash, without the "sha256:" prefix. */
export function shortRevision(hash: string): string {
  return hash.replace(/^sha256:/, "").slice(0, 12);
}
