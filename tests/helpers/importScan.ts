import { createScanner } from "typescript/unstable/ast/scanner";
import { LanguageVariant, SyntaxKind } from "typescript/unstable/ast";

export type BoundaryRule = "sqlite" | "child_process" | "fs" | "model_runtime";

export type RestrictedImport = {
  rule: BoundaryRule;
  specifier: string;
};

const RULE_BY_SPECIFIER: Readonly<Record<string, BoundaryRule>> = {
  "better-sqlite3": "sqlite",
  "node:sqlite": "sqlite",
  child_process: "child_process",
  "node:child_process": "child_process",
  fs: "fs",
  "node:fs": "fs",
  "fs/promises": "fs",
  "node:fs/promises": "fs",
};

const FINISHES_EXPRESSION = new Set<SyntaxKind>([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.StringLiteral,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateTail,
  SyntaxKind.ThisKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
]);

type ScannedToken = {
  kind: SyntaxKind;
  value: string;
};

type Frame = "template" | "brace";

function languageVariant(fileName: string): LanguageVariant {
  return fileName.endsWith(".tsx") || fileName.endsWith(".jsx")
    ? LanguageVariant.JSX
    : LanguageVariant.Standard;
}

function tokenize(sourceText: string, fileName: string): ScannedToken[] {
  const scanner = createScanner(true, languageVariant(fileName), sourceText);
  const tokens: ScannedToken[] = [];
  const frames: Frame[] = [];
  let expressionFollows = true;
  while (true) {
    let kind = scanner.scan();
    if (kind === SyntaxKind.EndOfFile) break;
    if (
      (kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
      expressionFollows
    ) {
      kind = scanner.reScanSlashToken();
    }
    if (kind === SyntaxKind.CloseBraceToken && frames.at(-1) === "template") {
      kind = scanner.reScanTemplateToken(false);
      frames.pop();
      if (kind === SyntaxKind.TemplateMiddle) frames.push("template");
    } else if (kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle) {
      frames.push("template");
    } else if (kind === SyntaxKind.OpenBraceToken) {
      frames.push("brace");
    } else if (kind === SyntaxKind.CloseBraceToken && frames.at(-1) === "brace") {
      frames.pop();
    }
    const prefix = expressionFollows;
    if (kind === SyntaxKind.PlusPlusToken || kind === SyntaxKind.MinusMinusToken) {
      expressionFollows = prefix;
    } else {
      expressionFollows = !FINISHES_EXPRESSION.has(kind);
    }
    tokens.push({
      kind,
      value: kind === SyntaxKind.StringLiteral ? scanner.getTokenValue() : "",
    });
  }
  return tokens;
}

function addFromClause(
  tokens: readonly ScannedToken[],
  start: number,
  add: (specifier: string) => void,
): void {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const kind = tokens[index]?.kind;
    if (
      kind === SyntaxKind.OpenBraceToken ||
      kind === SyntaxKind.OpenParenToken ||
      kind === SyntaxKind.OpenBracketToken
    ) {
      depth += 1;
      continue;
    }
    if (
      kind === SyntaxKind.CloseBraceToken ||
      kind === SyntaxKind.CloseParenToken ||
      kind === SyntaxKind.CloseBracketToken
    ) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (kind === SyntaxKind.SemicolonToken) return;
    if (kind === SyntaxKind.ImportKeyword || kind === SyntaxKind.ExportKeyword) return;
    if (kind === SyntaxKind.FromKeyword && tokens[index + 1]?.kind === SyntaxKind.StringLiteral) {
      add(tokens[index + 1]?.value ?? "");
      return;
    }
  }
}

export function findRestrictedImports(sourceText: string, fileName: string): RestrictedImport[] {
  const tokens = tokenize(sourceText, fileName);
  const seen = new Set<string>();
  const found: RestrictedImport[] = [];
  const add = (specifier: string) => {
    const rule = RULE_BY_SPECIFIER[specifier];
    if (!rule) return;
    const key = `${rule}\0${specifier}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ rule, specifier });
  };
  for (let index = 0; index < tokens.length; index++) {
    const kind = tokens[index]?.kind;
    if (kind === SyntaxKind.ImportKeyword) {
      const next = tokens[index + 1];
      if (next?.kind === SyntaxKind.OpenParenToken) {
        if (tokens[index + 2]?.kind === SyntaxKind.StringLiteral) add(tokens[index + 2]?.value ?? "");
        continue;
      }
      if (next?.kind === SyntaxKind.StringLiteral) {
        add(next.value);
        continue;
      }
      addFromClause(tokens, index + 1, add);
      continue;
    }
    if (kind === SyntaxKind.ExportKeyword) {
      addFromClause(tokens, index + 1, add);
      continue;
    }
    if (kind === SyntaxKind.RequireKeyword) {
      if (tokens[index - 1]?.kind === SyntaxKind.DotToken) continue;
      if (
        tokens[index + 1]?.kind === SyntaxKind.OpenParenToken &&
        tokens[index + 2]?.kind === SyntaxKind.StringLiteral
      ) {
        add(tokens[index + 2]?.value ?? "");
      }
    }
  }
  return found;
}
