import { PACKAGE_NAME } from "../package-meta.js";
import {
  GITHUB_REPO,
  UPDATE_FETCH_TIMEOUT_MS,
  UPDATE_FETCH_USER_AGENT,
  type UpdateCheckErrorCode,
} from "./constants.js";
import { dockerImageTagPublished } from "./dockerRegistry.js";
import type { InstallMethod } from "./types.js";
import { resolveNpmRegistryUrl } from "./registryConfig.js";
import { sanitizeReleaseNotes } from "./sanitizeNotes.js";
import type { UpdateReleaseNote } from "./statusTypes.js";
import {
  compareVersionsLoose,
  isNewerVersionAvailable,
  isStableRelease,
  nodeSatisfiesEngine,
  pickLatestStable,
  updateReleaseKind,
  versionsBetweenExclusive,
} from "./semverCompare.js";

export type RegistryPackageMeta = {
  latest: string | null;
  allVersions: string[];
  enginesNode: string | null;
};

export type ReleaseCheckResult =
  | {
      ok: true;
      latest: string | null;
      available: boolean;
      kind: "patch" | "minor" | "major" | null;
      nodeOk: boolean;
      enginesNode: string | null;
      releases: UpdateReleaseNote[];
    }
  | { ok: false; code: UpdateCheckErrorCode };

type NpmPackument = {
  "dist-tags"?: { latest?: string };
  versions?: Record<
    string,
    {
      engines?: { node?: string };
    }
  >;
};

type GitHubRelease = {
  tag_name?: string;
  published_at?: string;
  body?: string;
  html_url?: string;
};

export type ReleaseSourceDeps = {
  fetch: typeof fetch;
  env?: NodeJS.ProcessEnv;
  packageName?: string;
  githubRepo?: string;
  timeoutMs?: number;
};

const NPM_ABBREVIATED_ACCEPT = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8";

function fetchHeaders(accept = "application/json"): Record<string, string> {
  return {
    Accept: accept,
    "User-Agent": UPDATE_FETCH_USER_AGENT,
  };
}

async function fetchWithTimeout(
  deps: ReleaseSourceDeps,
  url: string,
  accept?: string,
): Promise<Response> {
  const timeoutMs = deps.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await deps.fetch(url, { headers: fetchHeaders(accept), signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRegistryPackageMeta(
  deps: ReleaseSourceDeps,
): Promise<RegistryPackageMeta | { code: UpdateCheckErrorCode }> {
  const packageName = deps.packageName ?? PACKAGE_NAME;
  const registry = resolveNpmRegistryUrl(deps.env ?? process.env);
  const url = `${registry}/${encodeURIComponent(packageName)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(deps, url, NPM_ABBREVIATED_ACCEPT);
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError") return { code: "update_registry_timeout" };
    return { code: "update_registry_error" };
  }
  if (!res.ok) return { code: "update_registry_error" };
  let body: NpmPackument;
  try {
    body = (await res.json()) as NpmPackument;
  } catch {
    return { code: "update_check_failed" };
  }
  const allVersions = Object.keys(body.versions ?? {}).filter(isStableRelease);
  const latestRaw = body["dist-tags"]?.latest?.trim();
  const latest =
    (latestRaw && isStableRelease(latestRaw) ? latestRaw : null) ??
    pickLatestStable(allVersions);
  const enginesNode =
    latest !== null
      ? body.versions?.[latest]?.engines?.node?.trim() ?? null
      : null;
  return { latest, allVersions, enginesNode: enginesNode || null };
}

export async function fetchGitHubReleaseNotes(
  deps: ReleaseSourceDeps,
  versions: string[],
): Promise<UpdateReleaseNote[]> {
  if (versions.length === 0) return [];
  const repo = deps.githubRepo ?? GITHUB_REPO;
  const url = `https://api.github.com/repos/${repo}/releases?per_page=100`;
  try {
    const res = await fetchWithTimeout(deps, url);
    if (!res.ok) return blankNotes(versions);
    const body = (await res.json()) as GitHubRelease[];
    if (!Array.isArray(body)) return blankNotes(versions);
    const byTag = new Map<string, GitHubRelease>();
    for (const entry of body) {
      const tag = entry.tag_name?.replace(/^v/i, "");
      if (!tag) continue;
      byTag.set(tag, entry);
    }
    return versions.map((version) => {
      const gh = byTag.get(version) ?? byTag.get(`v${version}`);
      const urlRelease =
        gh?.html_url ?? `https://github.com/${repo}/releases/tag/v${version}`;
      return {
        version,
        date: gh?.published_at ?? null,
        notes: gh?.body ? sanitizeReleaseNotes(gh.body) : "",
        url: urlRelease,
      };
    });
  } catch {
    return blankNotes(versions);
  }
}

function blankNotes(versions: string[]): UpdateReleaseNote[] {
  const repo = GITHUB_REPO;
  return versions.map((version) => ({
    version,
    date: null,
    notes: "",
    url: `https://github.com/${repo}/releases/tag/v${version}`,
  }));
}

export async function checkReleasesFromRegistry(
  deps: ReleaseSourceDeps,
  input: { currentVersion: string; runningNode: string; installMethod?: InstallMethod },
): Promise<ReleaseCheckResult> {
  const meta = await fetchRegistryPackageMeta(deps);
  if ("code" in meta) return { ok: false, code: meta.code };
  if (meta.latest === null) return { ok: false, code: "update_check_failed" };

  const available = isNewerVersionAvailable(input.currentVersion, meta.latest);
  const kind = available ? updateReleaseKind(input.currentVersion, meta.latest) : null;
  const nodeOk = nodeSatisfiesEngine(input.runningNode, meta.enginesNode ?? undefined);
  const inRange = available
    ? [...versionsBetweenExclusive(input.currentVersion, meta.latest, meta.allVersions), meta.latest]
    : [];
  const uniqueRange = [...new Set(inRange)].sort((a, b) => compareVersionsLoose(a, b) ?? 0);
  let offerUpdate = available;
  if (offerUpdate && input.installMethod === "docker") {
    const tagPublished = await dockerImageTagPublished(deps, meta.latest);
    if (!tagPublished) offerUpdate = false;
  }

  const releases = offerUpdate ? await fetchGitHubReleaseNotes(deps, uniqueRange) : [];

  return {
    ok: true,
    latest: offerUpdate ? meta.latest : null,
    available: offerUpdate,
    kind: offerUpdate ? kind : null,
    nodeOk,
    enginesNode: meta.enginesNode,
    releases,
  };
}