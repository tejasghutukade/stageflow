import { open } from "node:fs/promises";
import { ownerSearchText, type OwnerColumns } from "./owners.js";

/**
 * Search text rules that do not touch storage: term parsing, the match expression, body extraction.
 * The full-text index, its dirty queue and repair live in the SQLite store
 * (`runstore/sqlite/artifactSearchIndex.ts`) and are re-exported below for existing callers.
 */

/** First 64 KiB of UTF-8 text, cut on a code-point boundary. */
export const ARTIFACT_SEARCH_BODY_MAX_BYTES = 64 * 1024;

/** Dirty keys rebuilt per repair call. */
export const ARTIFACT_SEARCH_REPAIR_BATCH = 200;

/** Host-start repair spends at most this long per tick, then continues later. */
export const ARTIFACT_SEARCH_START_BUDGET_MS = 3000;

/**
 * bm25 column weights, in FTS column order:
 * title, description, tags, summary, owner, body.
 * Title and tags outweigh summary and description, which outweigh owner, which outweighs body.
 * A smaller (more negative) bm25 value ranks first.
 */
export const ARTIFACT_SEARCH_BM25 =
  "bm25(artifact_fts, 10.0, 5.0, 10.0, 5.0, 2.0, 1.0)";

const BODY_KINDS = new Set(["static.markdown", "static.text", "static.table"]);
const OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);
const TERM_RE = /\p{L}[\p{L}\p{M}\p{N}_]*|\p{N}[\p{L}\p{M}\p{N}_]*/gu;
const MAX_TERMS = 16;
const MAX_TERM_CHARS = 64;

export function artifactSearchBodyKind(kind: string): boolean {
  return BODY_KINDS.has(kind);
}

export function artifactSearchTerms(raw: string): string[] {
  const terms: string[] = [];
  for (const match of raw.matchAll(TERM_RE)) {
    const term = match[0] ?? "";
    if (term.length === 0 || OPERATORS.has(term.toUpperCase())) continue;
    terms.push(term.length > MAX_TERM_CHARS ? term.slice(0, MAX_TERM_CHARS) : term);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

/** Quoted terms AND-ed together. The last term is a prefix. Null when nothing remains. */
export function ftsMatchExpression(raw: string): string | null {
  const terms = artifactSearchTerms(raw);
  if (terms.length === 0) return null;
  return terms
    .map((term, index) => {
      const quoted = `"${term.replaceAll('"', '""')}"`;
      return index === terms.length - 1 ? `${quoted}*` : quoted;
    })
    .join(" AND ");
}

export function extractSearchBody(kind: string, bytes: Buffer): string {
  if (!artifactSearchBodyKind(kind)) return "";
  const slice = capUtf8(bytes, ARTIFACT_SEARCH_BODY_MAX_BYTES);
  return slice.toString("utf8").replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, " ");
}

export function capUtf8(bytes: Buffer, maxBytes: number): Buffer {
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  if (end > 0) {
    let lead = end - 1;
    while (lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
    const marker = bytes[lead]!;
    let need = 1;
    if ((marker & 0xe0) === 0xc0) need = 2;
    else if ((marker & 0xf0) === 0xe0) need = 3;
    else if ((marker & 0xf8) === 0xf0) need = 4;
    if (lead + need > end) end = lead;
  }
  return bytes.subarray(0, end);
}

export function artifactSearchOwnerText(row: OwnerColumns): string {
  return ownerSearchText(row);
}

export function artifactSearchTagsText(tagsJson: string | null): string {
  if (tagsJson == null || tagsJson.trim() === "") return "";
  try {
    const parsed = JSON.parse(tagsJson) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((tag): tag is string => typeof tag === "string").join(" ");
    }
  } catch {
    return tagsJson;
  }
  return tagsJson;
}

export async function readBoundedSearchFile(absolute: string): Promise<Buffer> {
  const handle = await open(absolute, "r");
  try {
    const buf = Buffer.alloc(ARTIFACT_SEARCH_BODY_MAX_BYTES + 4);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}


export {
  artifactFtsReady,
  artifactSearchPendingCount,
  artifactSearchQueryFailsForTests,
  ensureArtifactSearchIndex,
  hideArtifactFromSearch,
  loadArtifactSearchBody,
  noteArtifactFtsQueryFailed,
  reindexArtifactSearchKey,
  repairArtifactSearchBudget,
  repairArtifactSearchOnHostStart,
  repairDirtyArtifactSearch,
  resetArtifactSearchForTests,
  setArtifactSearchAfterUnindexForTests,
  setArtifactSearchBeforeRepairWriteForTests,
  setArtifactSearchDdlForTests,
  setArtifactSearchQueryFailureForTests,
  setArtifactSearchWriteFailureForTests,
  stopArtifactSearchRepair,
  syncArtifactSearch,
  unindexArtifactSearch,
} from "../runstore/sqlite/artifactSearchIndex.js";
