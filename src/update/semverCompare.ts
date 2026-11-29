import semver from "semver";

export function compareVersionsLoose(a: string, b: string): number | null {
  const left = semver.parse(a, { loose: true });
  const right = semver.parse(b, { loose: true });
  if (!left || !right) return null;
  return semver.compare(
    new semver.SemVer(`${left.major}.${left.minor}.${left.patch}`, left.loose),
    new semver.SemVer(`${right.major}.${right.minor}.${right.patch}`, right.loose),
  );
}

export function isStableRelease(version: string): boolean {
  const parsed = semver.parse(version, { loose: true });
  if (!parsed) return false;
  return parsed.prerelease.length === 0;
}

export function isNewerVersionAvailable(current: string, latest: string): boolean {
  const cmp = compareVersionsLoose(current, latest);
  return cmp !== null && cmp < 0;
}

export function updateReleaseKind(
  current: string,
  latest: string,
): "patch" | "minor" | "major" | null {
  const diff = semver.diff(
    semver.coerce(current, { loose: true })?.version ?? current,
    semver.coerce(latest, { loose: true })?.version ?? latest,
  );
  if (diff === "major" || diff === "minor" || diff === "patch") return diff;
  return null;
}

export function versionsBetweenExclusive(current: string, latest: string, allVersions: string[]): string[] {
  const stable = allVersions.filter(isStableRelease);
  return stable.filter((version) => {
    const afterCurrent = compareVersionsLoose(current, version);
    const beforeLatest = compareVersionsLoose(version, latest);
    return afterCurrent !== null && afterCurrent < 0 && beforeLatest !== null && beforeLatest <= 0;
  });
}

export function pickLatestStable(versions: string[]): string | null {
  const stable = versions.filter(isStableRelease);
  let best: string | null = null;
  for (const version of stable) {
    if (best === null || (compareVersionsLoose(best, version) ?? -1) < 0) {
      best = version;
    }
  }
  return best;
}

export function nodeSatisfiesEngine(runningNode: string, enginesNode: string | undefined): boolean {
  if (enginesNode === undefined || enginesNode.trim() === "") return true;
  const found = semver.valid(semver.coerce(runningNode, { loose: true }) ?? runningNode);
  if (!found) return false;
  try {
    return semver.satisfies(found, enginesNode.trim(), { loose: true, includePrerelease: false });
  } catch {
    return false;
  }
}