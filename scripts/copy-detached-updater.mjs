import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const destDir = path.join(root, "dist", "update");
mkdirSync(destDir, { recursive: true });
copyFileSync(
  path.join(root, "src", "update", "detachedUpdater.mjs"),
  path.join(destDir, "detachedUpdater.mjs"),
);
