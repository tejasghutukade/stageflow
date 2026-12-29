import { describe, expect, it } from "vitest";
import {
  runCatalogDiskStatusLabel,
  runCatalogDiskStatusTone,
} from "./runCatalogSnapshotLabels";

describe("runCatalogSnapshotLabels", () => {
  it("labels disk status for the file list", () => {
    expect(runCatalogDiskStatusLabel("unchanged")).toBe("Matches current file");
    expect(runCatalogDiskStatusLabel("modified")).toBe("Changed on disk");
    expect(runCatalogDiskStatusLabel("missing")).toBe("Missing on disk");
    expect(runCatalogDiskStatusLabel("unchecked")).toBe("Not checked");
  });

  it("maps disk status to tone", () => {
    expect(runCatalogDiskStatusTone("unchanged")).toBe("ok");
    expect(runCatalogDiskStatusTone("modified")).toBe("warn");
    expect(runCatalogDiskStatusTone("missing")).toBe("muted");
  });
});