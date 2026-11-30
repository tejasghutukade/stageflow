import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as is from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";
import type { Node, SourceFile } from "typescript/unstable/ast";

function isModelRuntimeCreate(callee: Node): boolean {
  return (
    is.isPropertyAccessExpression(callee) &&
    callee.name.text === "create" &&
    is.isIdentifier(callee.expression) &&
    callee.expression.text === "ModelRuntime"
  );
}

function hasModelRuntimeCreateCall(sourceFile: SourceFile): boolean {
  let found = false;
  const visit = (node: Node): void => {
    if (found) return;
    if (is.isCallExpression(node) && isModelRuntimeCreate(node.expression)) {
      found = true;
      return;
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return found;
}

/** True when the source contains a `ModelRuntime.create(...)` call expression. Comments and strings do not count. */
export function callsModelRuntimeCreate(sourceText: string, fileName: string): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), "stageflow-model-runtime-scan-"));
  const abs = path.join(dir, path.basename(fileName) || "sample.ts");
  writeFileSync(abs, sourceText, "utf8");
  const api = new API();
  try {
    const snap = api.updateSnapshot({ openFiles: [abs] });
    try {
      const sourceFile = snap.getDefaultProjectForFile(abs)?.program.getSourceFile(abs);
      return sourceFile ? hasModelRuntimeCreateCall(sourceFile) : false;
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The files among `absPaths` that contain a `ModelRuntime.create(...)` call expression, parsed in one snapshot. */
export function findModelRuntimeCreateFiles(absPaths: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (absPaths.length === 0) return out;
  const api = new API();
  try {
    const snap = api.updateSnapshot({ openFiles: [...absPaths] });
    try {
      for (const abs of absPaths) {
        const sourceFile = snap.getDefaultProjectForFile(abs)?.program.getSourceFile(abs);
        if (sourceFile && hasModelRuntimeCreateCall(sourceFile)) out.add(abs);
      }
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
  }
  return out;
}
