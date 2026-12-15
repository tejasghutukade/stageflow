import { LOCAL_OWNER } from "../owner/ownerScope.js";
import path from "node:path";
import {
  applyRestoreArchive,
  RestoreError,
} from "../runstore/restore.js";
import { StoreSchemaError } from "../runstore/sqlite/storeSchemaError.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { probeGlobalServiceDetailed } from "../server/ensureGlobalService.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";


function restoreCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export const RESTORE_USAGE = `Usage:
  sf restore <file> [--force] [--json]

Restores a Stageflow backup or an archive made by sf archive. The Host must be down (probed via /livez).
Never autostarts a Host. Previous state.db and any file an archive replaces are moved aside, not deleted.`;

export type RestoreCommandIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIo: RestoreCommandIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

type ParsedRestoreArgs = {
  help: boolean;
  file?: string;
  force: boolean;
  json: boolean;
};

function parseRestoreArgs(args: string[]): ParsedRestoreArgs {
  let help = false;
  let file: string | undefined;
  let force = false;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg?.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (file === undefined) {
      file = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return { help, file, force, json };
}

export async function runRestoreCommand(
  args: string[],
  options: {
    io?: Partial<RestoreCommandIo>;
    probe?: typeof probeGlobalServiceDetailed;
  } = {},
): Promise<number> {
  const out: RestoreCommandIo = { ...defaultIo, ...options.io };

  let parsed: ParsedRestoreArgs;
  try {
    parsed = parseRestoreArgs(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    out.error(message);
    out.error(RESTORE_USAGE);
    return 1;
  }

  if (parsed.help) {
    out.error(RESTORE_USAGE);
    return 0;
  }

  if (!parsed.file) {
    if (parsed.json) {
      out.log(JSON.stringify({ ok: false, error: "Missing <file>", code: "restore_file_missing" }));
      return 1;
    }
    out.error("Missing <file>");
    out.error(RESTORE_USAGE);
    return 1;
  }
  const archiveFile = parsed.file;

  try {
    const result = await restoreCall(() => applyRestoreArchive({
      archivePath: path.resolve(archiveFile),
      artifactOwner: LOCAL_OWNER,
      homeDir: globalStageflowHome(),
      force: parsed.force,
      probe: options.probe,
    }));
    if (parsed.json) {
      out.log(JSON.stringify({ ok: true, ...result }));
    } else {
      if (result.warnings && result.warnings.length > 0) {
        for (const warning of result.warnings) {
          out.error(`warning: ${warning.message}`);
        }
      }
      if (result.published_artifact_integrity && result.published_artifact_integrity.length > 0) {
        for (const finding of result.published_artifact_integrity) {
          out.error(
            `published artifact integrity: ${finding.code} ${finding.path} (key=${finding.key} v${finding.version})${finding.detail ? ` — ${finding.detail}` : ""}`,
          );
        }
      }
      out.log(
        `Restored schema_version=${result.schema_version}` +
          (result.kind === "archive"
            ? ` (archive: ${result.files_restored} files${result.secrets_restored ? `, ${result.secrets_restored} secret files` : ""}${result.links_skipped && result.links_skipped.length > 0 ? `, ${result.links_skipped.length} links skipped` : ""}; replaced files kept as *.pre-restore-${result.pre_restore_stamp})`
            : "") +
          (result.missing_a2a_artifact_rows > 0
            ? ` (missing A2A artifact bytes: ${result.missing_a2a_artifact_rows})`
            : ""),
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof RestoreError || err instanceof StoreSchemaError) {
      const prefix = `${err.code}: `;
      const message = err.message.startsWith(prefix) ? err.message.slice(prefix.length) : err.message;
      if (parsed.json) {
        out.log(JSON.stringify({ ok: false, error: message, code: err.code }));
      } else {
        out.error(`${err.code}: ${message}`);
      }
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      out.log(JSON.stringify({ ok: false, error: message }));
    } else {
      out.error(message);
    }
    return 1;
  }
}
