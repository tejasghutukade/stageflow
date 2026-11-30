import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SyntaxKind } from "typescript/unstable/ast";
import * as is from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";
import type { Node, SourceFile } from "typescript/unstable/ast";

export type ProcessEnvWrite = {
  /** Env name as written: property id, string literal, or bracket identifier text. Object.assign → "*". */
  variable: string;
  line: number;
};

function isProcessEnv(expr: Node): boolean {
  return (
    is.isPropertyAccessExpression(expr) &&
    expr.name.text === "env" &&
    is.isIdentifier(expr.expression) &&
    expr.expression.text === "process"
  );
}

function envVariableName(left: Node): string | undefined {
  if (!is.isPropertyAccessExpression(left) && !is.isElementAccessExpression(left)) {
    return undefined;
  }
  if (!isProcessEnv(left.expression)) return undefined;
  if (is.isPropertyAccessExpression(left)) {
    return left.name.text;
  }
  const arg = left.argumentExpression;
  if (is.isStringLiteral(arg) || is.isNoSubstitutionTemplateLiteral(arg)) {
    return arg.text;
  }
  if (is.isIdentifier(arg)) {
    return arg.text;
  }
  return undefined;
}

function assignmentOperatorIsWrite(op: SyntaxKind): boolean {
  return (
    op === SyntaxKind.EqualsToken ||
    op === SyntaxKind.QuestionQuestionEqualsToken ||
    op === SyntaxKind.BarBarEqualsToken ||
    op === SyntaxKind.AmpersandAmpersandEqualsToken ||
    op === SyntaxKind.PlusEqualsToken ||
    op === SyntaxKind.MinusEqualsToken ||
    op === SyntaxKind.AsteriskEqualsToken ||
    op === SyntaxKind.SlashEqualsToken ||
    op === SyntaxKind.PercentEqualsToken ||
    op === SyntaxKind.AsteriskAsteriskEqualsToken ||
    op === SyntaxKind.AmpersandEqualsToken ||
    op === SyntaxKind.BarEqualsToken ||
    op === SyntaxKind.CaretEqualsToken ||
    op === SyntaxKind.LessThanLessThanEqualsToken ||
    op === SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    op === SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken
  );
}

function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.text.slice(0, node.getStart()).split("\n").length;
}

function collectWrites(sourceFile: SourceFile): ProcessEnvWrite[] {
  const writes: ProcessEnvWrite[] = [];
  const visit = (node: Node): void => {
    if (is.isBinaryExpression(node) && assignmentOperatorIsWrite(node.operatorToken.kind)) {
      const variable = envVariableName(node.left);
      if (variable !== undefined) {
        writes.push({ variable, line: lineOf(sourceFile, node) });
      }
    } else if (is.isDeleteExpression(node)) {
      const variable = envVariableName(node.expression);
      if (variable !== undefined) {
        writes.push({ variable, line: lineOf(sourceFile, node) });
      }
    } else if (is.isCallExpression(node)) {
      const callee = node.expression;
      if (
        is.isPropertyAccessExpression(callee) &&
        callee.name.text === "assign" &&
        is.isIdentifier(callee.expression) &&
        callee.expression.text === "Object" &&
        node.arguments.length > 0 &&
        isProcessEnv(node.arguments[0]!)
      ) {
        writes.push({ variable: "*", line: lineOf(sourceFile, node) });
      }
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return writes;
}

/**
 * Find writes to `process.env` via the TypeScript AST
 * (`typescript/unstable/sync` SourceFile + BinaryExpression / DeleteExpression / CallExpression).
 * TypeScript 7 no longer exports classic `createSourceFile`; this is the supported parse path.
 */
export function findProcessEnvWrites(sourceText: string, fileName: string): ProcessEnvWrite[] {
  const dir = mkdtempSync(path.join(tmpdir(), "stageflow-env-write-scan-"));
  const base = path.basename(fileName) || "sample.ts";
  const abs = path.join(dir, base);
  writeFileSync(abs, sourceText, "utf8");
  const api = new API();
  try {
    const snap = api.updateSnapshot({ openFiles: [abs] });
    try {
      const project = snap.getDefaultProjectForFile(abs);
      const sourceFile = project?.program.getSourceFile(abs);
      if (!sourceFile) return [];
      return collectWrites(sourceFile);
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Parse many on-disk files in one TypeScript API snapshot (for the architecture ratchet). */
export function findProcessEnvWritesInFiles(
  absPaths: readonly string[],
): Map<string, ProcessEnvWrite[]> {
  const out = new Map<string, ProcessEnvWrite[]>();
  if (absPaths.length === 0) return out;
  const api = new API();
  try {
    const snap = api.updateSnapshot({ openFiles: [...absPaths] });
    try {
      for (const abs of absPaths) {
        const project = snap.getDefaultProjectForFile(abs);
        const sourceFile = project?.program.getSourceFile(abs);
        if (!sourceFile) continue;
        const writes = collectWrites(sourceFile);
        if (writes.length > 0) out.set(abs, writes);
      }
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
  }
  return out;
}
