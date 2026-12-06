import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { globalStageflowHome } from "../project/globalHome.js";
import { StoreOpenError } from "./sqlite/storeOpenError.js";

const VIRTUAL_FS_ROOTS = ["/proc", "/sys", "/dev"];

function isVirtual(target: string): boolean {
  return VIRTUAL_FS_ROOTS.some((root) => target === root || target.startsWith(`${root}/`));
}

function assertNotVirtual(dir: string): void {
  if (isVirtual(path.resolve(dir))) throw new Error("path is on a virtual filesystem");
  let probe = path.resolve(dir);
  for (;;) {
    try {
      const real = realpathSync(probe);
      const rest = path.relative(probe, path.resolve(dir));
      const target = rest === "" ? real : path.join(real, rest);
      if (isVirtual(target)) {
        throw new Error("path is on a virtual filesystem");
      }
      if (!statSync(real).isDirectory()) throw new Error("parent is not a directory");
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = path.dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }
}

export function assertTmpdirUsable(
  env: NodeJS.ProcessEnv = process.env,
): string {
  let raw = env.TMPDIR ?? env.TMP ?? env.TEMP;
  if (raw === undefined || raw.trim() === "") {
    const soft = path.join(globalStageflowHome(), "tmp");
    process.env.TMPDIR = soft;
    raw = soft;
  }
  const dir = raw.trim();
  try {
    assertNotVirtual(dir);
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new StoreOpenError(
      `tmpdir_unusable: TMPDIR=${dir} is not writable (${message})`,
      "tmpdir_unusable",
      { path: dir },
    );
  }
  if (env.SQLITE_TMPDIR === undefined || env.SQLITE_TMPDIR.trim() === "") {
    process.env.SQLITE_TMPDIR = dir;
  }
  return dir;
}
