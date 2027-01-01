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

/** What a full-text token is made of; everything else, `_` included, separates tokens. */
const TOKEN_RE = /[\p{L}\p{M}\p{N}\p{Co}]+/gu;

/** The words of a text as the SQLite index compares them: lowercased, with Latin accents removed. */
function searchTokens(text: string): string[] {
  const folded = text.normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").toLowerCase();
  return folded.match(TOKEN_RE) ?? [];
}

/**
 * Whether every term matches a whole word of some field, the last term also as a prefix. A term of
 * several words (`a_b`) matches them next to each other in one field.
 */
export function artifactSearchTextMatches(fields: readonly string[], terms: readonly string[]): boolean {
  const words = fields.map(searchTokens);
  return terms.every((term, index) => {
    const wanted = searchTokens(term);
    const prefix = index === terms.length - 1;
    const last = wanted.length - 1;
    return words.some((field) =>
      field.some((_, start) =>
        wanted.every((want, offset) => {
          const word = field[start + offset];
          return word !== undefined && (prefix && offset === last ? word.startsWith(want) : word === want);
        }),
      ),
    );
  });
}
