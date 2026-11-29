import semver from "semver";
import type { InstallMethod, UpdateCapability, UpdateCommand } from "./types.js";

const PRIVILEGE_NOTE =
  "Your npm global prefix is not writable by this user. You may need your own privilege tool (for example sudo) to run the install command. Stageflow never runs sudo for you.";

function minorLine(version: string): string | null {
  const parsed = semver.parse(version, { loose: true });
  if (!parsed) return null;
  return `${parsed.major}.${parsed.minor}`;
}

function dockerMinorTagNote(
  current: string,
  latest: string,
  kind: "patch" | "minor" | "major" | null,
): string {
  const currentMinor = minorLine(current);
  const latestMinor = minorLine(latest);
  if (!currentMinor || !latestMinor) {
    return "Use the exact version tag above unless you intentionally track a floating minor tag.";
  }
  if (kind === "patch" || currentMinor === latestMinor) {
    return `If you run the :${currentMinor} minor tag, re-pulling that tag is enough for this patch update.`;
  }
  return `If you run the :${currentMinor} minor tag, switch to :${latestMinor} for this ${kind ?? "update"}.`;
}

function replacePlaceholders(
  text: string,
  targetVersion: string,
  currentVersion: string,
): string {
  return text.replaceAll("<version>", targetVersion).replaceAll("<previous>", currentVersion);
}

function pinCommandList(
  commands: UpdateCommand[],
  targetVersion: string,
  currentVersion: string,
): UpdateCommand[] {
  return commands.map((command) => ({
    ...command,
    text: replacePlaceholders(command.text, targetVersion, currentVersion),
  }));
}

export function pinUpdateCapability(
  capability: UpdateCapability,
  input: {
    targetVersion: string;
    currentVersion: string;
    kind: "patch" | "minor" | "major" | null;
    installMethod: InstallMethod;
  },
): UpdateCapability {
  if (capability.kind !== "command") return capability;

  const commands = pinCommandList(capability.commands, input.targetVersion, input.currentVersion);
  const notes: UpdateCommand[] = [];

  if (capability.reason === "prefix_not_writable") {
    notes.push({ id: "prefix_privilege_note", text: PRIVILEGE_NOTE, copyable: false });
  }
  if (input.installMethod === "docker") {
    notes.push({
      id: "docker_minor_tag_note",
      text: dockerMinorTagNote(input.currentVersion, input.targetVersion, input.kind),
      copyable: false,
    });
  }

  return {
    ...capability,
    commands: [...commands, ...notes],
  };
}