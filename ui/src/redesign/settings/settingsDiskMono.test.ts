import { describe, expect, it } from "vitest";
import { publishedArtifactsDiskMono } from "./settingsDiskMono";

const format = (n: number) => `${n} B`;

describe("publishedArtifactsDiskMono", () => {
  it("omits indexed when count is absent or zero", () => {
    expect(
      publishedArtifactsDiskMono(
        { artifacts_bytes: 100, published_artifact_count: 2, published_version_count: 3 },
        format,
      ),
    ).toBe("100 B · 2 published · 3 versions");
    expect(
      publishedArtifactsDiskMono(
        { artifacts_bytes: 100, published_artifact_count: 2, published_version_count: 3, indexed_artifact_count: 0 },
        format,
      ),
    ).toBe("100 B · 2 published · 3 versions");
  });

  it("includes indexed when count is positive", () => {
    expect(
      publishedArtifactsDiskMono(
        { artifacts_bytes: 50, published_artifact_count: 1, published_version_count: 1, indexed_artifact_count: 37 },
        format,
      ),
    ).toBe("50 B · 1 published · 1 versions · 37 indexed");
  });
});