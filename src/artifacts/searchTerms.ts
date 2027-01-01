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

/**
 * The rules below follow FTS5 `unicode61 remove_diacritics 2`, which the SQLite index uses.
 * What a token is made of: letters, digits and private use. Marks, `_` and the rest separate tokens.
 */
const TOKEN_RE = /[\p{L}\p{N}\p{Co}]+/gu;
/** Letters `toLowerCase` leaves apart that FTS5 folds together (`ς` and `σ`, `µ` and `μ`). */
const EXTRA_FOLD_RE = /[\u00B5\u017F\u03C2\u03D0\u03D1\u03D5\u03D6\u03F0\u03F1\u03F5\u1E9B\u1FBE]/g;
/** Everything but the capitals newer than SQLite's Unicode tables, which FTS5 does not fold. */
const FOLDED_RUN_RE =
  /[^\u037F\u0528-\u052F\u13A0-\u13F5\u1C89-\u1CBF\u2C2F\uA698-\uA69B\uA796-\uA79F\uA7AB-\uA7F5\u{104B0}-\u{104D3}\u{10570}-\u{10595}\u{10C80}-\u{10CB2}\u{10D50}-\u{10D65}\u{118A0}-\u{118BF}\u{16E40}-\u{16EB8}\u{1E900}-\u{1E921}]+/gu;
/** Latin letters, decomposed to drop their accents. FTS5 keeps those of `ǡ ǣ ǯ ǽ ǿ`. */
const LATIN_RE = /(?![\u01E1\u01E3\u01EF\u01FD\u01FF])\p{Script=Latin}/gu;
/** The combining marks FTS5 drops, in any script. */
const DROPPED_MARKS_RE = /[\u0300-\u0304\u0306-\u030C\u030F\u0311\u031B\u0323-\u0328\u032D\u032E\u0330\u0331]/g;

/** The words of a text as the SQLite index compares them: case folded, with Latin accents removed. */
function searchTokens(text: string): string[] {
  const folded = text
    .replace(FOLDED_RUN_RE, (run) => run.toLowerCase())
    .replace(EXTRA_FOLD_RE, (letter) => letter.toUpperCase().toLowerCase())
    .replace(LATIN_RE, (letter) => letter.normalize("NFD"))
    .replace(DROPPED_MARKS_RE, "");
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
