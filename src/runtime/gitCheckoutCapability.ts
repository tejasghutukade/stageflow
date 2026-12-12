import { createHash } from "node:crypto";
import type { ToolExecutor } from "../toolExecutor/types.js";
import type {
  CheckoutCapability,
  CheckoutChange,
  CheckoutSnapshot,
} from "./completionCheckRunner.js";

const CAPTURE_TIMEOUT_MS = 120_000;
/** About 120 bytes a file: room for half a million paths. */
const CAPTURE_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Lists every tracked (`T`) and untracked, not ignored (`U`) path with its kind: `f` file, `l` symlink
 * (followed by its target), `o` anything else, `m` missing. Records are NUL-separated and end with an
 * empty field. Then one checksum per `f` path, in order, without the path. Needs bash, git, mktemp
 * and sha256sum or shasum. Each `git ls-files` writes to a file first, so a failure stops the script.
 */
const CAPTURE_SCRIPT = [
  "set -euo pipefail",
  "export GIT_TERMINAL_PROMPT=0 LC_ALL=C",
  "if command -v sha256sum >/dev/null 2>&1; then sum=(sha256sum)",
  "elif command -v shasum >/dev/null 2>&1; then sum=(shasum -a 256)",
  "else echo 'checkout snapshot needs sha256sum or shasum' >&2; exit 127; fi",
  "git rev-parse --is-inside-work-tree >/dev/null",
  "tracked=$(mktemp); untracked=$(mktemp); trap 'rm -f \"$tracked\" \"$untracked\"' EXIT",
  "git ls-files -z > \"$tracked\"",
  "git ls-files --others --exclude-standard -z > \"$untracked\"",
  "files=()",
  "record() {",
  "  if [ -L \"$2\" ]; then printf '%s\\0%s\\0l\\0%s\\0' \"$1\" \"$2\" \"$(readlink -- \"$2\")\"",
  "  elif [ -f \"$2\" ]; then printf '%s\\0%s\\0f\\0\\0' \"$1\" \"$2\"; files+=(\"./$2\")",
  "  elif [ -e \"$2\" ]; then printf '%s\\0%s\\0o\\0\\0' \"$1\" \"$2\"",
  "  else printf '%s\\0%s\\0m\\0\\0' \"$1\" \"$2\"; fi",
  "}",
  "while IFS= read -r -d '' f; do record T \"$f\"; done < \"$tracked\"",
  "while IFS= read -r -d '' f; do record U \"$f\"; done < \"$untracked\"",
  "printf '\\0'",
  "if [ \"${#files[@]}\" -gt 0 ]; then printf '%s\\0' \"${files[@]}\" | xargs -0 \"${sum[@]}\" | cut -c1-65; fi",
].join("\n");

type CapturedPath = { path: string; tracked: boolean; fingerprint: string };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseCapture(stdout: string): CapturedPath[] {
  const fields = stdout.split("\0");
  const end = fields.findIndex((field, index) => index % 4 === 0 && field === "");
  if (end < 0) throw new Error("checkout snapshot output is incomplete");
  const sums = fields
    .slice(end + 1)
    .join("\0")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => /^\\?([0-9a-f]{64})/.exec(line)?.[1]);
  const byPath = new Map<string, CapturedPath>();
  let next = 0;
  for (let index = 0; index < end; index += 4) {
    const [origin, file, kind, target] = fields.slice(index, index + 4) as [string, string, string, string];
    let fingerprint: string;
    if (kind === "f") {
      const sum = sums[next++];
      if (sum === undefined) throw new Error(`checkout snapshot could not hash ${file}`);
      fingerprint = `file:${sum}`;
    } else if (kind === "l") {
      fingerprint = `link:${sha256(target)}`;
    } else if (kind === "o") {
      fingerprint = "other";
    } else {
      fingerprint = "missing";
    }
    byPath.set(file, { path: file, tracked: origin === "T", fingerprint });
  }
  if (next !== sums.length) throw new Error("checkout snapshot hashes do not match its file list");
  return [...byPath.values()];
}

async function capture(executor: ToolExecutor): Promise<CheckoutSnapshot> {
  const run = await executor.exec({
    command: CAPTURE_SCRIPT,
    cwd: executor.workspace.root,
    timeoutMs: CAPTURE_TIMEOUT_MS,
    maxOutputBytes: CAPTURE_OUTPUT_BYTES,
  });
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.trim() || `checkout snapshot exited with code ${run.exitCode}`);
  }
  return {
    entries: parseCapture(run.stdout)
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(({ path, tracked, fingerprint }) => ({
        path,
        fingerprint: `${tracked ? "tracked" : "untracked"}:${fingerprint}`,
      })),
  };
}

/** Baselines stored before 0.73.24 also recorded the mode and size of a path that is not a file or link. */
function currentFormat(fingerprint: string): string {
  return fingerprint.replace(/:other:\d+:\d+$/, ":other");
}

function statusForAdded(fingerprint: string): CheckoutChange["status"] {
  return fingerprint.startsWith("untracked:") ? "untracked" : "added";
}

/**
 * Git-backed checkout observation rooted at `executor.workspace.root`. It fingerprints tracked and
 * untracked files before the agent runs, so pre-existing changes are not attributed to the stage and
 * content changes do not disappear behind a shared Git status.
 */
export function createGitCheckoutCapability(executor: ToolExecutor): CheckoutCapability {
  return {
    capture: () => capture(executor),
    async changesSince(before) {
      const after = await capture(executor);
      const earlier = new Map(
        before.entries.map((entry) => [entry.path, currentFormat(entry.fingerprint)]),
      );
      const later = new Map(
        after.entries.map((entry) => [entry.path, entry.fingerprint]),
      );
      const paths = [...new Set([...earlier.keys(), ...later.keys()])].sort();
      const changes: CheckoutChange[] = [];
      for (const file of paths) {
        const previous = earlier.get(file);
        const current = later.get(file);
        if (previous === undefined && current !== undefined) {
          changes.push({ path: file, status: statusForAdded(current) });
        } else if (previous !== undefined && current === undefined) {
          changes.push({ path: file, status: "deleted" });
        } else if (previous !== current) {
          changes.push({ path: file, status: "modified" });
        }
      }
      return changes;
    },
  };
}
