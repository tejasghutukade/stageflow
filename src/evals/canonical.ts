export { canonicalJson, sha256Hex } from "../util/canonicalJson.js";

export function hash6(fullHash: string): string {
  return fullHash.slice(0, 6);
}
