import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  browserHostForOwner,
  HostConfigError,
  loadHostConfig,
  readOpenRouterMaxTokens,
  redactHostConfig,
} from "../src/config/hostConfig.js";
import { SecretFromEnvError } from "../src/config/secretFromEnvOrFile.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";

const temps: string[] = [];

afterEach(() => {
  resetGlobalStageflowHomeForTests();
  for (const dir of temps.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function tempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sf-hostconfig-"));
  temps.push(dir);
  return dir;
}

describe("loadHostConfig", () => {
  it("rejects invalid STAGEFLOW_STAGE_STALL_SECONDS with config_invalid", () => {
    const home = tempHome();
    for (const value of ["", "nope", "-5", "10.5", "10m"]) {
      expect(() =>
        loadHostConfig({
          homeDir: home,
          env: { STAGEFLOW_STAGE_STALL_SECONDS: value },
        }),
      ).toThrow(HostConfigError);
      try {
        loadHostConfig({ homeDir: home, env: { STAGEFLOW_STAGE_STALL_SECONDS: value } });
      } catch (err) {
        expect(err).toBeInstanceOf(HostConfigError);
        expect((err as HostConfigError).code).toBe("config_invalid");
        expect((err as HostConfigError).key).toBe("STAGEFLOW_STAGE_STALL_SECONDS");
      }
    }
    expect(() =>
      loadHostConfig({ homeDir: home, env: { STAGEFLOW_STAGE_STALL_SECONDS: "0" } }),
    ).not.toThrow();
    expect(() =>
      loadHostConfig({ homeDir: home, env: { STAGEFLOW_AGENT_STALL_SECONDS: "" } }),
    ).not.toThrow();
  });

  it("accepts every documented agent and MCP env var", () => {
    const home = tempHome();
    const env = {
      STAGEFLOW_MCP_ENV_ALLOW: "NOTION_KEY",
      STAGEFLOW_AGENT_SESSION_IDLE_MINUTES: "30",
      STAGEFLOW_AGENT_STALL_SECONDS: "180",
      STAGEFLOW_STAGE_STALL_SECONDS: "180",
      STAGEFLOW_AGENT_CHANNEL_LISTENERS: "0",
      STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS: "1",
      STAGEFLOW_PUBLIC_CHAT_ORIGINS: "https://example.com",
    };
    expect(() => loadHostConfig({ homeDir: home, env })).not.toThrow();
  });

  it("fails on unknown config.yaml key with config_unknown_key", () => {
    const home = tempHome();
    writeFileSync(
      path.join(home, "config.yaml"),
      "not_a_real_key: true\n",
      "utf8",
    );
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: {},
      }),
    ).toThrow(HostConfigError);
    try {
      loadHostConfig({ homeDir: home, env: {} });
    } catch (err) {
      expect(err).toBeInstanceOf(HostConfigError);
      expect((err as HostConfigError).code).toBe("config_unknown_key");
      expect((err as HostConfigError).key).toBe("not_a_real_key");
    }
  });

  it("fails on unknown STAGEFLOW_* env unless allow-unknown", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_MAX_CONCURRENT_RUN: "3" },
      }),
    ).toThrow(/STAGEFLOW_MAX_CONCURRENT_RUN/);

    const cfg = loadHostConfig({
      homeDir: home,
      env: {
        STAGEFLOW_MAX_CONCURRENT_RUN: "3",
        STAGEFLOW_ALLOW_UNKNOWN_CONFIG: "1",
      },
    });
    expect(cfg.allowUnknownConfig).toBe(true);
    expect(cfg.warnings.some((w) => w.includes("STAGEFLOW_MAX_CONCURRENT_RUN"))).toBe(
      true,
    );
  });

  it("accepts STAGEFLOW_TELEMETRY as a known env key", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_TELEMETRY: "1" },
      }),
    ).not.toThrow();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_TELEMETRY: "0" },
      }),
    ).not.toThrow();
  });

  it("accepts telemetry PostHog override env keys", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: {
          STAGEFLOW_TELEMETRY_ENDPOINT: "http://127.0.0.1:9/batch/",
          STAGEFLOW_TELEMETRY_KEY: "phc_test",
        },
      }),
    ).not.toThrow();
  });

  it("accepts STAGEFLOW_SECRET_REGISTRY as a known env key", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_SECRET_REGISTRY: "DUMMY_SECRET" },
      }),
    ).not.toThrow();
  });

  it("accepts STAGEFLOW_BUILD_SHA and other Dockerfile Host envs", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: {
          STAGEFLOW_HOME: home,
          STAGEFLOW_CREDENTIAL_HOME: home,
          STAGEFLOW_BIND: "0.0.0.0",
          STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND: "1",
          STAGEFLOW_NO_AUTOSTART: "1",
          STAGEFLOW_NO_OPEN: "1",
          STAGEFLOW_BUILD_SHA: "abc123def456",
          STAGEFLOW_STAGE_CONTAINER_IMAGE: "stageflow-bash:v1",
        },
      }),
    ).not.toThrow();
  });

  it("accepts STAGEFLOW_OPENROUTER_MAX_TOKENS and defaults the cap to 32768", () => {
    const home = tempHome();
    expect(loadHostConfig({ homeDir: home, env: {} }).openRouterMaxTokens).toBe(32_768);
    expect(
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_OPENROUTER_MAX_TOKENS: "0" },
      }).openRouterMaxTokens,
    ).toBe(0);
    expect(
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_OPENROUTER_MAX_TOKENS: "65536" },
      }).openRouterMaxTokens,
    ).toBe(65_536);
  });

  it("readOpenRouterMaxTokens rejects an invalid value with config_invalid", () => {
    expect(() => readOpenRouterMaxTokens({ STAGEFLOW_OPENROUTER_MAX_TOKENS: "banana" })).toThrow(HostConfigError);
    try {
      readOpenRouterMaxTokens({ STAGEFLOW_OPENROUTER_MAX_TOKENS: "banana" });
    } catch (err) {
      expect((err as HostConfigError).code).toBe("config_invalid");
    }
  });

  it("fails boot on STAGEFLOW_OPENROUTER_MAX_TOKENS=banana", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_OPENROUTER_MAX_TOKENS: "banana" },
      }),
    ).toThrow(HostConfigError);
    try {
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_OPENROUTER_MAX_TOKENS: "banana" },
      });
    } catch (err) {
      expect((err as HostConfigError).code).toBe("config_invalid");
      expect((err as HostConfigError).message).toMatch(/STAGEFLOW_OPENROUTER_MAX_TOKENS/);
    }
  });

  it("fails boot on STAGEFLOW_MAX_CONCURRENT_RUNS=banana", () => {
    const home = tempHome();
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_MAX_CONCURRENT_RUNS: "banana" },
      }),
    ).toThrow(HostConfigError);
    try {
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_MAX_CONCURRENT_RUNS: "banana" },
      });
    } catch (err) {
      expect((err as HostConfigError).code).toBe("config_invalid");
    }
  });

  it("precedence: override > env > file > default", () => {
    const home = tempHome();
    writeFileSync(
      path.join(home, "config.yaml"),
      "max_concurrent_runs: 2\n",
      "utf8",
    );
    const fromFile = loadHostConfig({ homeDir: home, env: {} });
    expect(fromFile.maxConcurrentRuns).toBe(2);

    const fromEnv = loadHostConfig({
      homeDir: home,
      env: { STAGEFLOW_MAX_CONCURRENT_RUNS: "5" },
    });
    expect(fromEnv.maxConcurrentRuns).toBe(5);

    const fromOverride = loadHostConfig({
      homeDir: home,
      env: { STAGEFLOW_MAX_CONCURRENT_RUNS: "5" },
      overrides: { maxConcurrentRuns: 9 },
    });
    expect(fromOverride.maxConcurrentRuns).toBe(9);

    const defaults = loadHostConfig({
      homeDir: tempHome(),
      env: {},
      configFilePath: null,
    });
    expect(defaults.maxConcurrentRuns).toBe(3);
    expect(defaults.requireControlToken).toBe(false);
  });

  it("require_control_token defaults off and env overrides the file", () => {
    const home = tempHome();
    writeFileSync(path.join(home, "config.yaml"), "require_control_token: true\n", "utf8");
    expect(loadHostConfig({ homeDir: home, env: {} }).requireControlToken).toBe(true);
    expect(
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_REQUIRE_CONTROL_TOKEN: "0" },
      }).requireControlToken,
    ).toBe(false);
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: { STAGEFLOW_REQUIRE_CONTROL_TOKEN: "yes" },
      }),
    ).toThrow(HostConfigError);
  });

  it("both plain and _FILE secret → error", () => {
    const home = tempHome();
    const tokenFile = path.join(home, "token");
    writeFileSync(tokenFile, "x".repeat(32), "utf8");
    expect(() =>
      loadHostConfig({
        homeDir: home,
        env: {
          STAGEFLOW_CONTROL_TOKEN: "y".repeat(32),
          STAGEFLOW_CONTROL_TOKEN_FILE: tokenFile,
        },
      }),
    ).toThrow(SecretFromEnvError);
  });

  it("redacted echo shows set/unset for secrets only", () => {
    const home = tempHome();
    const cfg = loadHostConfig({
      homeDir: home,
      env: { STAGEFLOW_CONTROL_TOKEN: "z".repeat(32) },
      configFilePath: null,
    });
    const echo = redactHostConfig(cfg);
    expect(echo.secrets).toEqual({
      controlToken: "set",
      readToken: "unset",
    });
    expect(JSON.stringify(echo)).not.toContain("z".repeat(8));
  });

  it("reads trust_workspace_config from file only", () => {
    const home = tempHome();
    mkdirSync(path.join(home, "proj"), { recursive: true });
    writeFileSync(
      path.join(home, "config.yaml"),
      "trust_workspace_config:\n  - /abs/proj\n",
      "utf8",
    );
    const cfg = loadHostConfig({ homeDir: home, env: {} });
    expect(cfg.trustWorkspaceConfig).toEqual(["/abs/proj"]);
  });

  describe("browser launch options", () => {
    const load = (yaml: string) => {
      const home = tempHome();
      writeFileSync(path.join(home, "config.yaml"), yaml, "utf8");
      return loadHostConfig({ env: {}, homeDir: home });
    };

    it("is off by default", () => {
      const c = loadHostConfig({ env: {}, homeDir: tempHome() });
      expect(c.browserLaunchArgs).toEqual([]);
      expect(c.browserExecutablePath).toBeUndefined();
    });

    it("accepts launch_args and an absolute executable_path", () => {
      const c = load(
        "browser:\n  launch_args:\n    - --no-sandbox\n    - --use-angle=swiftshader\n  executable_path: /usr/bin/chromium\n",
      );
      expect(c.browserLaunchArgs).toEqual(["--no-sandbox", "--use-angle=swiftshader"]);
      expect(c.browserExecutablePath).toBe("/usr/bin/chromium");
    });

    it("defaults dialog_timeout_seconds to 60 and accepts a positive integer", () => {
      expect(loadHostConfig({ env: {}, homeDir: tempHome() }).browserDialogTimeoutSeconds).toBe(60);
      expect(load("browser: {}\n").browserDialogTimeoutSeconds).toBe(60);
      expect(load("browser:\n  dialog_timeout_seconds: 30\n").browserDialogTimeoutSeconds).toBe(30);
    });

    it.each([
      ["zero", "0"],
      ["negative", "-5"],
      ["fraction", "1.5"],
      ["string", "'60'"],
    ])("rejects a %s dialog_timeout_seconds", (_name, value) => {
      expect(() => load(`browser:\n  dialog_timeout_seconds: ${value}\n`)).toThrow(HostConfigError);
    });

    it("defaults to the local host and accepts a container host with limits", () => {
      const defaults = loadHostConfig({ env: {}, homeDir: tempHome() });
      expect(defaults.browserHost).toBe("local");
      expect(defaults.browserContainer).toEqual({
        image: "stageflow-browser-sandbox:local",
        shmSize: "1g",
        memory: "1g",
        pidsLimit: 512,
      });
      const c = load(
        "browser:\n  host: container\n  container:\n    image: registry.example/sf-browser:1.2\n    shm_size: 512m\n    memory: 2g\n    pids_limit: 256\n",
      );
      expect(c.browserHost).toBe("container");
      expect(c.browserContainer).toEqual({
        image: "registry.example/sf-browser:1.2",
        shmSize: "512m",
        memory: "2g",
        pidsLimit: 256,
      });
    });

    it("reads the attach host and its debugging address", () => {
      const c = load("browser:\n  host: attach\n  attach:\n    cdp_url: http://host.docker.internal:9222\n");
      expect(c.browserHost).toBe("attach");
      expect(c.browserAttach).toEqual({ cdpUrl: "http://host.docker.internal:9222" });
      expect(load("browser: {}\n").browserAttach).toBeUndefined();
      const owner = load("browser:\n  owner_hosts:\n    local: attach\n  attach:\n    cdp_url: ws://127.0.0.1:9222\n");
      expect(browserHostForOwner(owner, "local")).toBe("attach");
    });

    it.each([
      ["attach without an address", "browser:\n  host: attach\n"],
      ["owner attach without an address", "browser:\n  owner_hosts:\n    local: attach\n"],
      ["unknown attach key", "browser:\n  attach:\n    cdp_url: http://127.0.0.1:9222\n    token: x\n"],
      ["bad scheme", "browser:\n  attach:\n    cdp_url: ftp://127.0.0.1:9222\n"],
      ["not a url", "browser:\n  attach:\n    cdp_url: not a url\n"],
      ["credentials in the address", "browser:\n  attach:\n    cdp_url: http://user:pw@127.0.0.1:9222\n"],
      ["non-string address", "browser:\n  attach:\n    cdp_url: 9222\n"],
    ])("rejects %s", (_name, yaml) => {
      expect(() => load(yaml)).toThrow(HostConfigError);
    });

    it("reads the login host and pinned profiles", () => {
      const c = load(
        "browser:\n  login_host: attach\n  profile_hosts:\n    indeed-test: attach\n  attach:\n    cdp_url: http://host.docker.internal:9222\n",
      );
      expect(c.browserLoginHost).toBe("attach");
      expect(c.browserProfileHosts).toEqual({ "indeed-test": "attach" });
      const plain = load("browser: {}\n");
      expect(plain.browserLoginHost).toBeUndefined();
      expect(plain.browserProfileHosts).toEqual({});
    });

    it.each([
      ["login_host without an address", "browser:\n  login_host: attach\n"],
      ["profile_hosts without an address", "browser:\n  profile_hosts:\n    a: attach\n"],
      ["unknown login host", "browser:\n  login_host: cloud\n  attach:\n    cdp_url: http://127.0.0.1:9222\n"],
      ["bad pinned profile name", "browser:\n  profile_hosts:\n    ../x: attach\n  attach:\n    cdp_url: http://127.0.0.1:9222\n"],
      ["bad pinned host", "browser:\n  profile_hosts:\n    a: local\n  attach:\n    cdp_url: http://127.0.0.1:9222\n"],
      ["profile_hosts not a map", "browser:\n  profile_hosts: [a]\n  attach:\n    cdp_url: http://127.0.0.1:9222\n"],
    ])("rejects %s", (_name, yaml) => {
      expect(() => load(yaml)).toThrow(HostConfigError);
    });

    it("selects the adapter per owner scope with the global host as the default", () => {
      expect(load("browser: {}\n").browserOwnerHosts).toEqual({});
      const c = load("browser:\n  host: local\n  owner_hosts:\n    tenant-2: container\n");
      expect(browserHostForOwner(c, "tenant-2")).toBe("container");
      expect(browserHostForOwner(c, "local")).toBe("local");
      expect(browserHostForOwner(c, "tenant-3")).toBe("local");
    });

    it.each([
      ["bad owner host", "browser:\n  owner_hosts:\n    tenant-2: cloud\n"],
      ["bad owner scope", "browser:\n  owner_hosts:\n    ../x: container\n"],
      ["owner hosts not a map", "browser:\n  owner_hosts: [container]\n"],
    ])("rejects %s", (_name, yaml) => {
      expect(() => load(yaml)).toThrow(HostConfigError);
    });

    it.each([
      ["unknown host", "browser:\n  host: cloud\n"],
      ["unknown container key", "browser:\n  container:\n    privileged: true\n"],
      ["bad image", "browser:\n  container:\n    image: 'a b'\n"],
      ["bad memory", "browser:\n  container:\n    memory: lots\n"],
      ["zero pids", "browser:\n  container:\n    pids_limit: 0\n"],
    ])("rejects %s", (_name, yaml) => {
      expect(() => load(yaml)).toThrow(HostConfigError);
    });

    it("accepts an empty list and an empty browser block", () => {
      expect(load("browser:\n  launch_args: []\n").browserLaunchArgs).toEqual([]);
      expect(load("browser: {}\n").browserExecutablePath).toBeUndefined();
    });

    it.each([
      ["string launch_args", "browser:\n  launch_args: --no-sandbox\n"],
      ["non-string item", "browser:\n  launch_args: [1]\n"],
      ["empty item", "browser:\n  launch_args: ['']\n"],
      ["comma in item", "browser:\n  launch_args: ['--a,--b']\n"],
      ["newline in item", "browser:\n  launch_args: [\"--a\\n--b\"]\n"],
      ["relative executable", "browser:\n  executable_path: chromium\n"],
      ["empty executable", "browser:\n  executable_path: ''\n"],
      ["non-string executable", "browser:\n  executable_path: 3\n"],
    ])("rejects %s", (_name, yaml) => {
      expect(() => load(yaml)).toThrow(HostConfigError);
    });

    it("still rejects unknown browser keys", () => {
      expect(() => load("browser:\n  display: ':1'\n")).toThrow(/Unknown key "display" under browser/);
    });
  });
});

describe("STAGEFLOW_STAGE_HEARTBEAT_SECONDS", () => {
  it("accepts whole seconds up to a day and rejects anything else", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "sf-heartbeat-config-"));
    for (const value of ["0", "30", "86400"]) {
      expect(() => loadHostConfig({ homeDir: home, env: { STAGEFLOW_STAGE_HEARTBEAT_SECONDS: value } })).not.toThrow();
    }
    for (const value of ["", "-1", "1.5", "soon", "86401"]) {
      expect(() => loadHostConfig({ homeDir: home, env: { STAGEFLOW_STAGE_HEARTBEAT_SECONDS: value } })).toThrow(
        /STAGEFLOW_STAGE_HEARTBEAT_SECONDS/,
      );
    }
    rmSync(home, { recursive: true, force: true });
  });
});
