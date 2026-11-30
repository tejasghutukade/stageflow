import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeFlags } from "typescript/unstable/ast";
import * as is from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";
import type { Expression, Node, SourceFile, VariableStatement } from "typescript/unstable/ast";

export type ModuleStateHit = {
  name: string;
  line: number;
};

const UPPER_SNAKE = /^[A-Z][A-Z0-9_]*$/;
const MUTABLE_CTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.text.slice(0, node.getStart()).split("\n").length;
}

function unwrap(expr: Expression): Expression {
  let cur: Expression = expr;
  for (;;) {
    if (is.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (is.isAsExpression(cur) || is.isSatisfiesExpression(cur) || is.isTypeAssertion(cur)) {
      cur = cur.expression;
      continue;
    }
    return cur;
  }
}

function isMutableConstInitializer(expr: Expression | undefined): boolean {
  if (expr === undefined) return false;
  const inner = unwrap(expr);
  if (is.isNewExpression(inner) && is.isIdentifier(inner.expression)) {
    return MUTABLE_CTORS.has(inner.expression.text);
  }
  if (is.isArrayLiteralExpression(inner) && inner.elements.length === 0) return true;
  if (is.isObjectLiteralExpression(inner) && inner.properties.length === 0) return true;
  return false;
}

function boundNames(name: Node, out: string[]): void {
  if (is.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  if (is.isObjectBindingPattern(name) || is.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (is.isBindingElement(element)) boundNames(element.name, out);
    }
  }
}

function collectFromVariableStatement(
  sourceFile: SourceFile,
  statement: VariableStatement,
  hits: ModuleStateHit[],
): void {
  const list = statement.declarationList;
  const flags = list.flags;
  const isConst = (flags & NodeFlags.Const) !== 0;
  const isLetOrVar = !isConst;

  for (const decl of list.declarations) {
    if (!is.isIdentifier(decl.name)) {
      if (!isLetOrVar) continue;
      const names: string[] = [];
      boundNames(decl.name, names);
      for (const name of names) hits.push({ name, line: lineOf(sourceFile, decl) });
      continue;
    }
    const name = decl.name.text;
    if (isLetOrVar) {
      hits.push({ name, line: lineOf(sourceFile, decl) });
      continue;
    }
    if (UPPER_SNAKE.test(name)) continue;
    if (isMutableConstInitializer(decl.initializer)) {
      hits.push({ name, line: lineOf(sourceFile, decl) });
    }
  }
}

function collectModuleState(sourceFile: SourceFile): ModuleStateHit[] {
  const hits: ModuleStateHit[] = [];
  for (const statement of sourceFile.statements) {
    if (is.isVariableStatement(statement)) {
      collectFromVariableStatement(sourceFile, statement, hits);
    }
  }
  return hits;
}

/**
 * Find top-level module mutable state via the TypeScript AST
 * (`typescript/unstable/sync` SourceFile + top-level VariableStatement).
 * TypeScript 7 no longer exports classic `createSourceFile`; this is the supported parse path.
 *
 * Counts: every top-level `let`/`var` (each name bound by a destructuring pattern too); every top-level `const` whose initializer is
 * `new Map|Set|WeakMap|WeakSet`, `[]`, or `{}`, unless the name is UPPER_SNAKE_CASE.
 */
export function findModuleState(sourceText: string, fileName: string): ModuleStateHit[] {
  const dir = mkdtempSync(path.join(tmpdir(), "stageflow-module-state-scan-"));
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
      return collectModuleState(sourceFile);
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Parse many on-disk files in one TypeScript API snapshot (for the architecture ratchet). */
export function findModuleStateInFiles(
  absPaths: readonly string[],
): Map<string, ModuleStateHit[]> {
  const out = new Map<string, ModuleStateHit[]>();
  if (absPaths.length === 0) return out;
  const api = new API();
  try {
    const snap = api.updateSnapshot({ openFiles: [...absPaths] });
    try {
      for (const abs of absPaths) {
        const project = snap.getDefaultProjectForFile(abs);
        const sourceFile = project?.program.getSourceFile(abs);
        if (!sourceFile) continue;
        const hits = collectModuleState(sourceFile);
        if (hits.length > 0) out.set(abs, hits);
      }
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
  }
  return out;
}
