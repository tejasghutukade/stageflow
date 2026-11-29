import { globalStageflowHome } from "../project/globalHome.js";
import { readStageflowHomeId } from "../diagnostics/checks.js";
import {
  clientAuthorizationHeaders,
  resolveClientBearerToken,
} from "../server/controlToken.js";
import {
  hostBaseUrl,
  probeStageflowHost,
} from "../server/ensureGlobalService.js";
import type { UpdateStatus } from "../update/statusTypes.js";
import { updateCheckExitCode, UpdateService } from "../update/updateService.js";

export const UPDATE_USAGE = `Usage:
  sf update --check [--json]

Check for newer stable Stageflow releases.
Exit 0 when up to date, 10 when an update is available, 11 when checks are disabled, 1 on a check error.`;

type ParsedUpdateArgs = {
  help: boolean;
  json: boolean;
  check: boolean;
};

function parseUpdateArgs(args: string[]): ParsedUpdateArgs {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    return { help: true, json: false, check: false };
  }
  let json = false;
  let check = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "--check") check = true;
    else if (arg === "--help" || arg === "-h") return { help: true, json, check };
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (!check) throw new Error("sf update requires --check in this release");
  return { help: false, json, check };
}

function formatStatusLines(status: UpdateStatus): string[] {
  const lines = [
    `current: ${status.current}`,
    `latest: ${status.latest ?? "unknown"}`,
    `available: ${status.available ? "yes" : "no"}`,
    `install_method: ${status.installMethod}`,
    `checks_enabled: ${status.checksEnabled ? "yes" : "no"}`,
  ];
  if (status.checksDisabledReason) {
    lines.push(`checks_disabled_reason: ${status.checksDisabledReason}`);
  }
  if (status.lastCheckError) {
    lines.push(`last_check_error: ${status.lastCheckError}`);
  }
  if (status.kind) lines.push(`kind: ${status.kind}`);
  return lines;
}

async function fetchStatusFromHost(baseUrl: string): Promise<UpdateStatus> {
  const token = resolveClientBearerToken("POST");
  if (token === undefined) {
    throw new Error("Host is running but no control token is available for sf update --check");
  }
  const res = await fetch(`${baseUrl}/api/update/check`, {
    method: "POST",
    headers: {
      ...clientAuthorizationHeaders("POST"),
      "Content-Type": "application/json",
    },
  });
  const body = (await res.json()) as UpdateStatus & { status?: UpdateStatus; code?: string };
  if (res.status === 429 && body.status) return body.status;
  if (!res.ok) {
    throw new Error(`Host update check failed (${res.status})`);
  }
  return body as UpdateStatus;
}

export async function runUpdateCommand(
  args: string[],
  log: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseUpdateArgs(args);
  if (parsed.help) {
    log(UPDATE_USAGE);
    return 0;
  }

  const base = hostBaseUrl();
  const probe = await probeStageflowHost(base, {
    expectedHomeId: () => readStageflowHomeId(),
  });

  const status =
    probe === "up" || probe === "starting"
      ? await fetchStatusFromHost(base)
      : (
          await new UpdateService({
            homeDir: globalStageflowHome(),
            skipSchedule: true,
          }).checkNow()
        ).status;

  if (parsed.json) {
    log(JSON.stringify(status));
  } else {
    for (const line of formatStatusLines(status)) log(line);
  }
  return updateCheckExitCode(status);
}