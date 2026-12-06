import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertTmpdirUsable } from "../src/runstore/assertTmpdir.js";
import { StoreOpenError } from "../src/runstore/sqlite/storeOpenError.js";
import { buildEgressHealth } from "../src/net/proxy.js";
import {
  globalStageflowHome,
  resetGlobalStageflowHomeForTests,
} from "../src/project/globalHome.js";

describe("assertTmpdirUsable", () => {
  it("soft-defaults unset or whitespace-empty TMPDIR to $STAGEFLOW_HOME/tmp", () => {
    resetGlobalStageflowHomeForTests();
    const home = mkdtempSync(path.join(tmpdir(), "sf-tmpdir-home-"));
    const prevHome = process.env.STAGEFLOW_HOME;
    const prevTmp = process.env.TMPDIR;
    try {
      process.env.STAGEFLOW_HOME = home;
      resetGlobalStageflowHomeForTests();
      const soft = path.join(globalStageflowHome(), "tmp");
      expect(
        assertTmpdirUsable({
          TMPDIR: undefined,
          TMP: undefined,
          TEMP: undefined,
        }),
      ).toBe(soft);
      expect(existsSync(soft)).toBe(true);
      expect(
        assertTmpdirUsable({ TMPDIR: "  ", TMP: "", TEMP: "" }),
      ).toBe(soft);
    } finally {
      if (prevHome === undefined) delete process.env.STAGEFLOW_HOME;
      else process.env.STAGEFLOW_HOME = prevHome;
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      resetGlobalStageflowHomeForTests();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("still fails when explicit TMPDIR is unwritable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-tmpdir-ro-"));
    try {
      chmodSync(dir, 0o500);
      expect(() => assertTmpdirUsable({ TMPDIR: dir })).toThrow(StoreOpenError);
      try {
        assertTmpdirUsable({ TMPDIR: dir });
      } catch (err) {
        expect((err as StoreOpenError).code).toBe("tmpdir_unusable");
      }
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts writable TMPDIR", () => {
    const dir = process.env.TMPDIR ?? "/tmp";
    expect(assertTmpdirUsable({ TMPDIR: dir })).toBe(dir);
  });
});

describe("BUILD_SHA and egress", () => {
  it("egress never includes userinfo", () => {
    const egress = buildEgressHealth({
      HTTPS_PROXY: "http://user:secret@proxy.example:3128",
      HTTP_PROXY: "http://user:secret@proxy.example:3128",
    });
    expect(JSON.stringify(egress)).not.toMatch(/secret/);
    expect(egress.proxy_host).toBe("proxy.example:3128");
    expect(egress.https_proxy).toBe("set");
  });

  it("fails fast for a TMPDIR under /proc instead of hanging", () => {
    const started = Date.now();
    for (const bad of ["/proc/nope", "/proc/self/nope/deeper", "/sys/nope", "/dev/nope"]) {
      let caught: unknown;
      try {
        assertTmpdirUsable({ TMPDIR: bad });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StoreOpenError);
      expect((caught as StoreOpenError).code).toBe("tmpdir_unusable");
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 5_000);
});
