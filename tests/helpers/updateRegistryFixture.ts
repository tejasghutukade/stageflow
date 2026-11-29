import semver from "semver";
import type { HttpFixture } from "../fixtures/httpFixture.js";
import { PACKAGE_VERSION } from "../../src/package-meta.js";

/** Mock registry latest one minor above the built package (always newer than current). */
export const MOCK_UPDATE_LATEST =
  semver.inc(PACKAGE_VERSION, "minor") ?? `${PACKAGE_VERSION}-next`;

/** A later release used when tests simulate a second registry fetch. */
export const MOCK_UPDATE_LATER =
  semver.inc(MOCK_UPDATE_LATEST, "minor") ?? `${MOCK_UPDATE_LATEST}-next`;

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

export function queueGhcrToken(fixture: HttpFixture, token = "fixture-ghcr-token"): void {
  fixture.queue.push({ status: 200, body: JSON.stringify({ token }) });
}

export function queueGhcrManifest(fixture: HttpFixture, status = 200): void {
  fixture.queue.push({ status, body: status === 200 ? "{}" : "not found" });
}

export function queueDockerTagCheck(fixture: HttpFixture, published: boolean): void {
  queueGhcrToken(fixture);
  queueGhcrManifest(fixture, published ? 200 : 404);
}

export function queueReleaseCheckFixture(
  fixture: HttpFixture,
  input: {
    packument: string;
    releases?: Parameters<typeof queueGitHubReleases>[1];
    dockerTagPublished?: boolean;
  },
): void {
  queueRegistryResponse(fixture, input.packument);
  if (input.dockerTagPublished !== undefined) {
    queueDockerTagCheck(fixture, input.dockerTagPublished);
  }
  if (input.releases !== undefined) {
    queueGitHubReleases(fixture, input.releases);
  }
}