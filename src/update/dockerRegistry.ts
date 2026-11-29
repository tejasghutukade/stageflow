import {
  DOCKER_IMAGE_REPO,
  UPDATE_FETCH_TIMEOUT_MS,
  UPDATE_FETCH_USER_AGENT,
} from "./constants.js";
import type { ReleaseSourceDeps } from "./releaseSource.js";

function fetchHeaders(accept = "application/json"): Record<string, string> {
  return {
    Accept: accept,
    "User-Agent": UPDATE_FETCH_USER_AGENT,
  };
}

async function fetchWithTimeout(
  deps: ReleaseSourceDeps,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const timeoutMs = deps.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await deps.fetch(url, {
      ...init,
      headers: { ...fetchHeaders(), ...(init?.headers as Record<string, string> | undefined) },
      signal: ac.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function dockerImageTagPublished(
  deps: ReleaseSourceDeps,
  tag: string,
): Promise<boolean> {
  const scope = `repository:${DOCKER_IMAGE_REPO}:pull`;
  const tokenUrl = `https://ghcr.io/token?scope=${encodeURIComponent(scope)}`;
  let tokenRes: Response;
  try {
    tokenRes = await fetchWithTimeout(deps, tokenUrl);
  } catch {
    return false;
  }
  if (!tokenRes.ok) return false;
  let tokenBody: { token?: string };
  try {
    tokenBody = (await tokenRes.json()) as { token?: string };
  } catch {
    return false;
  }
  const token = tokenBody.token?.trim();
  if (!token) return false;

  const manifestUrl = `https://ghcr.io/v2/${DOCKER_IMAGE_REPO}/manifests/${encodeURIComponent(tag)}`;
  let manifestRes: Response;
  try {
    manifestRes = await fetchWithTimeout(deps, manifestUrl, {
      headers: {
        Accept:
          "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json",
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    return false;
  }
  return manifestRes.ok;
}