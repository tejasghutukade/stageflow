#!/usr/bin/env node
// Builds dist/functions/runner.bundle.mjs: the function runner and the QuickJS release wasm in one
// file. The Host copies it into a stage container to run function code there (docs/functions.md).
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const outfile = process.argv[2] ?? path.join(root, "dist", "functions", "runner.bundle.mjs");

await build({
  entryPoints: [path.join(root, "src", "functions", "runnerBundle.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  legalComments: "none",
  loader: { ".wasm": "binary" },
  banner: {
    js: "import { createRequire as __sfCreateRequire } from 'node:module'; const require = __sfCreateRequire(import.meta.url);",
  },
  logLevel: "warning",
});
