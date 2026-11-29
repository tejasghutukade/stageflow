import { describe, expect, it, vi } from "vitest";
import { FIXTURE_APPLY_RESTARTING, FIXTURE_OUTCOME_ROLLED_BACK } from "./updateFixtures";
import { createUpdateReconnectWatcher } from "./updateReconnectWatcher";
import type { LivezBody } from "./updateApi";

describe("update reconnect watcher", () => {
  it("does not reload while the Host is down", async () => {
    const reload = vi.fn();
    const poller = vi.fn(async (): Promise<LivezBody | null> => null);
    const handle = createUpdateReconnectWatcher({
      poller,
      reload,
      getStatus: () => FIXTURE_APPLY_RESTARTING,
      currentUiVersion: "0.9.0",
      targetVersion: "0.10.0",
      pollMs: 20,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads once when livez reports the target version", async () => {
    const reload = vi.fn();
    let calls = 0;
    const poller = vi.fn(async (): Promise<LivezBody | null> => {
      calls += 1;
      if (calls < 2) return null;
      return { ok: true, version: "0.10.0" };
    });
    const handle = createUpdateReconnectWatcher({
      poller,
      reload,
      getStatus: () => FIXTURE_APPLY_RESTARTING,
      currentUiVersion: "0.9.0",
      targetVersion: "0.10.0",
      pollMs: 20,
    });
    await new Promise((r) => setTimeout(r, 120));
    handle.stop();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload when the Host returns on the baseline version after rollback", async () => {
    const reload = vi.fn();
    let calls = 0;
    const rolled = {
      ...FIXTURE_OUTCOME_ROLLED_BACK,
      current: "0.9.0",
    };
    const poller = vi.fn(async (): Promise<LivezBody | null> => {
      calls += 1;
      if (calls < 2) return null;
      return { ok: true, version: "0.9.0" };
    });
    const handle = createUpdateReconnectWatcher({
      poller,
      reload,
      getStatus: () => rolled,
      currentUiVersion: "0.9.0",
      targetVersion: "0.10.0",
      pollMs: 20,
    });
    await new Promise((r) => setTimeout(r, 120));
    handle.stop();
    expect(reload).not.toHaveBeenCalled();
  });
});