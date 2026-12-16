/**
 * How raw search text becomes terms. Every artifact store parses a query with this, so a store
 * outside Core matches the same terms as Core's (exported from `stageflow/kernel`).
 */

/** Words that full-text engines read as operators. They are dropped, never matched. */
export const ARTIFACT_SEARCH_OPERATORS: readonly string[] = ["AND", "OR", "NOT", "NEAR"];

/** At most this many terms are kept; later ones are ignored. */
export const ARTIFACT_SEARCH_MAX_TERMS = 16;

/** A longer term is cut to this many characters. */
export const ARTIFACT_SEARCH_MAX_TERM_CHARS = 64;

const OPERATORS = new Set(ARTIFACT_SEARCH_OPERATORS);
/** A term starts with a letter or digit and runs over letters, marks, digits and `_`. */
const TERM_RE = /\p{L}[\p{L}\p{M}\p{N}_]*|\p{N}[\p{L}\p{M}\p{N}_]*/gu;

/** The terms of a raw query, in order: operators dropped, each cut to the maximum length. */
export function artifactSearchTerms(raw: string): string[] {
  const terms: string[] = [];
  for (const match of raw.matchAll(TERM_RE)) {
    const term = match[0] ?? "";
    if (term.length === 0 || OPERATORS.has(term.toUpperCase())) continue;
    terms.push(term.length > ARTIFACT_SEARCH_MAX_TERM_CHARS ? term.slice(0, ARTIFACT_SEARCH_MAX_TERM_CHARS) : term);
    if (terms.length >= ARTIFACT_SEARCH_MAX_TERMS) break;
  }
  return terms;
}
