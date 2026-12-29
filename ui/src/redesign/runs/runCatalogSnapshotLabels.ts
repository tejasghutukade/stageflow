import type { RunCatalogFileDiskStatus } from "../../api";

export function runCatalogDiskStatusLabel(status: RunCatalogFileDiskStatus): string {
  switch (status) {
    case "unchanged":
      return "Matches current file";
    case "modified":
      return "Changed on disk";
    case "missing":
      return "Missing on disk";
    case "unchecked":
      return "Not checked";
  }
}

export function runCatalogDiskStatusTone(
  status: RunCatalogFileDiskStatus,
): "ok" | "warn" | "muted" {
  switch (status) {
    case "unchanged":
      return "ok";
    case "modified":
      return "warn";
    case "missing":
    case "unchecked":
      return "muted";
  }
}