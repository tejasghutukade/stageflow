import { realpathSync } from "node:fs";
import path from "node:path";
import { isConfinedOwner } from "../owner/confinement.js";

function realOrResolve(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The real path of `target`, following links in the part of it that exists. A dangling link stays unresolved. */
export function realpathOfNearest(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(existing), ...rest.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

export function isPathWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isInsideProjectRoot(projectRoot: string, candidate: string): boolean {
  // A confined owner's path is followed through every existing link, so a file not yet written cannot leave the root.
  const real = isConfinedOwner() ? realpathOfNearest : realOrResolve;
  return isPathWithin(real(projectRoot), real(candidate));
}
