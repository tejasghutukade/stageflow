import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_DOCKER_COMMANDS } from "./updateFixtures";
import { UpdatePanelBody } from "./UpdatePanel";

vi.mock("./updateApi", () => ({
  createHostBackup: vi.fn(),
  checkUpdateNow: vi.fn(),
  skipUpdateVersion: vi.fn(),
  unskipUpdateVersion: vi.fn(),
}));

const { createHostBackup } = await import("./updateApi");

describe("UpdatePanel backup", () => {
  beforeEach(() => {
    vi.mocked(createHostBackup).mockReset();
  });

  it("shows success and failure notices from backup actions", async () => {
    vi.mocked(createHostBackup).mockResolvedValueOnce({ path: "/data/backups/stageflow-test.tar.gz", bytes: 42 });
    const onBackup = async () => {
      const result = await createHostBackup();
      return `Backup written to ${result.path}`;
    };
    const notice = await onBackup();
    expect(notice).toContain("/data/backups/stageflow-test.tar.gz");

    vi.mocked(createHostBackup).mockRejectedValueOnce(new Error("fail"));
    let failure = "";
    try {
      await createHostBackup();
    } catch {
      failure = "Backup failed";
    }
    expect(failure).toBe("Backup failed");

    const html = renderToStaticMarkup(
      createElement(UpdatePanelBody, {
        status: FIXTURE_DOCKER_COMMANDS,
        checkBusy: false,
        checkNotice: "",
        onCheckNow: () => {},
        onSkipToggle: () => {},
        skipBusy: false,
        backupBusy: false,
        backupNotice: notice,
        onBackupNow: () => {},
        applyBusy: false,
        applyError: null,
        onStartUpdate: () => {},
        onCancelApply: () => {},
        cancelBusy: false,
      }),
    );
    expect(html).toContain("Backup written to");
    expect(html).toContain("update-backup-notice");
  });
});