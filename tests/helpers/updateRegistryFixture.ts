import type { HttpFixture } from "../fixtures/httpFixture.js";

export function npmPackumentBody(input: {
  latest: string;
  versions: Record<string, { engines?: { node?: string } }>;
}): string {
  return JSON.stringify({
    name: "stageflow",
    "dist-tags": { latest: input.latest },
    versions: input.versions,
  });
}

export function queueRegistryResponse(
  fixture: HttpFixture,
  body: string,
): void {
  fixture.queue.push({ status: 200, body });
}

export function queueGitHubReleases(
  fixture: HttpFixture,
  releases: Array<{ tag_name: string; published_at?: string; body?: string; html_url?: string }>,
): void {
  fixture.queue.push({ status: 200, body: JSON.stringify(releases) });
}