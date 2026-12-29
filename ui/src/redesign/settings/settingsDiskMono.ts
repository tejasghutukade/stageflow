export function publishedArtifactsDiskMono(
  disk: {
    artifacts_bytes: number;
    published_artifact_count: number;
    published_version_count: number;
    indexed_artifact_count?: number;
  },
  formatDiskBytes: (n: number) => string,
): string {
  const indexed = disk.indexed_artifact_count ?? 0;
  return `${formatDiskBytes(disk.artifacts_bytes)} · ${disk.published_artifact_count} published · ${disk.published_version_count} versions${indexed > 0 ? ` · ${indexed} indexed` : ""}`;
}