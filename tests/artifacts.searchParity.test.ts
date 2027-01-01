import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ftsMatchExpression } from "../src/artifacts/search.js";
import { artifactSearchTerms, artifactSearchTextMatches } from "../src/artifacts/searchTerms.js";

function ftsMatches(text: string, query: string): boolean {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize = 'unicode61 remove_diacritics 2')");
    db.prepare("INSERT INTO t(x) VALUES (?)").run(text);
    return db.prepare("SELECT 1 FROM t WHERE t MATCH ?").get(ftsMatchExpression(query)) !== undefined;
  } finally {
    db.close();
  }
}

describe("in-memory word matching follows FTS5 unicode61", () => {
  it.each([
    ["ёлка", "е", false],
    ["йод", "и", false],
    ["한글".normalize("NFD"), "하", false],
    ["한글", "하", false],
    ["Ꭰ", "ꭰ", false],
    ["ΟΔΟΣ", "οδοσ", true],
    ["ſtop", "stop", true],
    ["µm", "μm", true],
    ["ϐ", "β", true],
    ["हिन्दी", "न", true],
    ["हिन्दी", "हिन्दी", true],
    ["Ǣ", "æ", false],
    ["Crème İstanbul", "creme istanbul", true],
    ["cafe\u0301", "cafe", true],
    ["е\u0308лка", "елка", true],
  ])("%s against %s", (text, query, expected) => {
    expect(ftsMatches(text, query)).toBe(expected);
    expect(artifactSearchTextMatches([text], artifactSearchTerms(query))).toBe(expected);
  });
});
