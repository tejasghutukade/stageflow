import { describe, expect, it } from "vitest";
import {
  AMBIENT_BLOCKED_ENV_NAMES,
  FOREVER_DENIED_SECRET_NAMES,
  STAGE_ENV_ALLOW,
  STAGE_ENV_PASSTHROUGH,
  buildStageEnvironment,
  envNameSet,
  isForeverDeniedSecret,
} from "../src/runtime/stageEnvironment.js";
import { SF_STAGE_WORKER } from "../src/runtime/stageWorkerProtocol.js";
import { BashPreflightError, resolveBashPath } from "../src/preflight/bash.js";

describe("buildStageEnvironment", () => {
  const baseHost = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/operator",
    USER: "op",
    LANG: "en_US.UTF-8",
    STAGEFLOW_HOME: "/tmp/sf-home",
    STAGEFLOW_CURSOR_EXTENSION: "/tmp/pi-cursor-sdk/dist/index.js",
    STAGEFLOW_OPENROUTER_MAX_TOKENS: "8192",
    STAGEFLOW_STAGE_CONTAINER_IMAGE: "stageflow-bash:v1",
    STAGEFLOW_STAGE_READONLY_DIR: "/Volumes/work/policy-samples",
    STAGEFLOW_CONTROL_TOKEN: "control-token-value-32chars-min!!",
    STAGEFLOW_READ_TOKEN: "read-token-value-32-characters-ok!",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GITHUB_TOKEN: "ghp_secret_token_value",
    CUSTOM_OK: "custom-value",
    HTTP_PROXY: "http://proxy.example:8080",
  };

  it("allowlist-only child omits denylisted and undeclared ambient vars", () => {
    const { env, warnings, passthroughActive } = buildStageEnvironment({
      hostEnv: baseHost,
      attemptHome: "/tmp/attempt-home",
    });
    expect(passthroughActive).toBe(false);
    expect(warnings).toEqual([]);
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.STAGEFLOW_HOME).toBeUndefined();
    expect(env.STAGEFLOW_CURSOR_EXTENSION).toBe(
      "/tmp/pi-cursor-sdk/dist/index.js",
    );
    expect(env.STAGEFLOW_OPENROUTER_MAX_TOKENS).toBe("8192");
    expect(env.STAGEFLOW_STAGE_CONTAINER_IMAGE).toBe("stageflow-bash:v1");
    expect(env.STAGEFLOW_STAGE_READONLY_DIR).toBe("/Volumes/work/policy-samples");
    expect(env.HTTP_PROXY).toBe("http://proxy.example:8080");
    expect(env.HOME).toBe("/tmp/attempt-home");
    expect(env[SF_STAGE_WORKER]).toBe("1");
    expect(env.STAGEFLOW_CONTROL_TOKEN).toBeUndefined();
    expect(env.STAGEFLOW_READ_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.CUSTOM_OK).toBeUndefined();
    expect(env.USER).toBe("op");
  });

  it("PASSTHROUGH=all restores ambient non-denylisted vars and warns", () => {
    const { env, warnings, passthroughActive } = buildStageEnvironment({
      hostEnv: { ...baseHost, [STAGE_ENV_PASSTHROUGH]: "all" },
      packageVersion: "0.24.0",
      grants: {
        env: {},
        registeredSecretNames: ["MY_SECRET"],
        declaredSecretNames: [],
      },
    });
    expect(passthroughActive).toBe(true);
    expect(warnings.some((w) => w.includes("0.26.0"))).toBe(true);
    expect(env.CUSTOM_OK).toBe("custom-value");
    expect(env.STAGEFLOW_CONTROL_TOKEN).toBeUndefined();
    expect(env.STAGEFLOW_READ_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.MY_SECRET).toBeUndefined();
  });

  it("PASSTHROUGH skips undeclared registered NAME_FILE siblings", () => {
    const { env } = buildStageEnvironment({
      hostEnv: {
        ...baseHost,
        [STAGE_ENV_PASSTHROUGH]: "all",
        MY_SECRET: "registered-secret-value",
        MY_SECRET_FILE: "/host/secrets/my-secret",
      },
      grants: {
        env: {},
        registeredSecretNames: ["MY_SECRET"],
        declaredSecretNames: [],
      },
    });
    expect(env.MY_SECRET).toBeUndefined();
    expect(env.MY_SECRET_FILE).toBeUndefined();
  });

  it("ALLOW adds named var; denylist still wins", () => {
    const { env } = buildStageEnvironment({
      hostEnv: {
        ...baseHost,
        [STAGE_ENV_ALLOW]: "CUSTOM_OK,STAGEFLOW_CONTROL_TOKEN,GITHUB_TOKEN",
      },
    });
    expect(env.CUSTOM_OK).toBe("custom-value");
    expect(env.STAGEFLOW_CONTROL_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("as:env grant can inject GITHUB_TOKEN but never control token", () => {
    const { env } = buildStageEnvironment({
      hostEnv: baseHost,
      grants: {
        env: {
          GITHUB_TOKEN: "ghp_granted",
          STAGEFLOW_CONTROL_TOKEN: "should-not-appear",
        },
        registeredSecretNames: ["GITHUB_TOKEN", "STAGEFLOW_CONTROL_TOKEN"],
        declaredSecretNames: ["GITHUB_TOKEN", "STAGEFLOW_CONTROL_TOKEN"],
      },
    });
    expect(env.GITHUB_TOKEN).toBe("ghp_granted");
    expect(env.STAGEFLOW_CONTROL_TOKEN).toBeUndefined();
    expect(isForeverDeniedSecret("STAGEFLOW_CONTROL_TOKEN")).toBe(true);
    expect(FOREVER_DENIED_SECRET_NAMES.has("STAGEFLOW_READ_TOKEN")).toBe(true);
    expect(AMBIENT_BLOCKED_ENV_NAMES.has("GITHUB_TOKEN")).toBe(true);
  });

  it("runVars and cacheVars appear in the constructed env", () => {
    const { env } = buildStageEnvironment({
      hostEnv: baseHost,
      runVars: { STAGEFLOW_CHECKOUT: "/wt/run-1" },
      cacheVars: { STAGEFLOW_CACHE: "/tmp/sf-home/cache" },
    });
    expect(env.STAGEFLOW_CHECKOUT).toBe("/wt/run-1");
    expect(env.STAGEFLOW_CACHE).toBe("/tmp/sf-home/cache");
  });

  it("fork and verify share identical name sets for a fixed input", () => {
    const input = {
      hostEnv: baseHost,
      runVars: { STAGEFLOW_RUN_WORKSPACE: "/ws" },
      cacheVars: { STAGEFLOW_CACHE: "/cache" },
      attemptHome: "/empty-home",
    };
    const a = envNameSet(buildStageEnvironment(input).env);
    const b = envNameSet(buildStageEnvironment(input).env);
    expect([...a].sort()).toEqual([...b].sort());
  });

  it("passthrough and allow cannot put the data directory back", () => {
    const { env } = buildStageEnvironment({
      hostEnv: {
        ...baseHost,
        STAGEFLOW_STAGE_ENV_PASSTHROUGH: "all",
        STAGEFLOW_STAGE_ENV_ALLOW: "STAGEFLOW_HOME",
        STAGEFLOW_CREDENTIAL_HOME: "/tmp/sf-creds",
        SF_WORKER_STAGEFLOW_HOME: "/tmp/sf-home",
      },
    });
    expect(env.STAGEFLOW_HOME).toBeUndefined();
    expect(env.STAGEFLOW_CREDENTIAL_HOME).toBeUndefined();
    expect(env.SF_WORKER_STAGEFLOW_HOME).toBeUndefined();
  });

  it("never copies a control token into the stage environment", () => {
    const token = "control-token-value-32chars-min!!";
    const named = "named-drive-token-value-32chars!!";
    const file = "/tmp/stageflow-control-token";
    const { env } = buildStageEnvironment({
      hostEnv: {
        ...baseHost,
        STAGEFLOW_CONTROL_TOKEN: token,
        STAGEFLOW_CONTROL_TOKEN_FILE: file,
        STAGEFLOW_CONTROL_TOKEN_DRIVE: named,
        [STAGE_ENV_PASSTHROUGH]: "all",
        [STAGE_ENV_ALLOW]: "STAGEFLOW_CONTROL_TOKEN,STAGEFLOW_CONTROL_TOKEN_FILE,STAGEFLOW_CONTROL_TOKEN_DRIVE",
      },
      grants: {
        env: { STAGEFLOW_CONTROL_TOKEN: token },
        registeredSecretNames: [],
        declaredSecretNames: ["STAGEFLOW_CONTROL_TOKEN"],
      },
    });
    expect(Object.keys(env).some((name) => name === "STAGEFLOW_CONTROL_TOKEN" || name.startsWith("STAGEFLOW_CONTROL_TOKEN_"))).toBe(false);
    expect(JSON.stringify(env)).not.toContain(token);
    expect(JSON.stringify(env)).not.toContain(named);
    expect(JSON.stringify(env)).not.toContain(file);
  });
});

describe("resolveBashPath", () => {
  it("resolves bash on PATH", () => {
    const bash = resolveBashPath(process.env);
    expect(bash.length).toBeGreaterThan(0);
    expect(bash.endsWith("bash") || bash.includes("/bash")).toBe(true);
  });

  it("missing bash → named error", () => {
    expect(() => resolveBashPath({ PATH: "/nonexistent/bin" })).toThrow(
      BashPreflightError,
    );
    try {
      resolveBashPath({ PATH: "/nonexistent/bin" });
    } catch (err) {
      expect(err).toBeInstanceOf(BashPreflightError);
      expect((err as BashPreflightError).code).toBe("bash_not_found");
    }
  });
});
