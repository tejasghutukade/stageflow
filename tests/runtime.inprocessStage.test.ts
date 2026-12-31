import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveHostMcpServer } from "../src/config/mcpHostCatalog.js";
import { resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import {
  buildInprocessStageEnv,
  stageRunsInWorker,
  workerFallbackReason,
} from "../src/runtime/inprocessStage.js";
import { verifyCommandExecutor } from "../src/runtime/verifiedStageExecution.js";

const hostEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: "/host/home",
  SF_TEST_HOST_ONLY: "host-secret",
  ANTHROPIC_API_KEY: "sk-host",
  OPENAI_API_KEY_FILE: "/host/key",
  STAGEFLOW_AGENT_AUTH_PATH: "/host/auth.json",
};

const grants = {
  env: { DECLARED_TOKEN: "granted" },
  registeredSecretNames: ["DECLARED_TOKEN"],
  declaredSecretNames: ["DECLARED_TOKEN"],
};

describe("buildInprocessStageEnv", () => {
  const { env } = buildInprocessStageEnv({
    hostEnv,
    owner: LOCAL_OWNER,
    grants,
    attemptHome: "/attempt/home",
    binding: { env: {}, kind: "unbound" },
  });

  it("leaves out what is not on the allowlist", () => {
    expect(env.SF_TEST_HOST_ONLY).toBeUndefined();
    expect(env.HOME).toBe("/attempt/home");
  });

  it("carries no provider variable and no auth path", () => {
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY_FILE).toBeUndefined();
    expect(Object.keys(env).filter((name) => /AUTH_PATH|AUTH_JSON/i.test(name))).toEqual([]);
  });

  it("shows a declared secret", () => {
    expect(env.DECLARED_TOKEN).toBe("granted");
  });

  it("is what a command verify check sees", async () => {
    const executor = verifyCommandExecutor({ owner: LOCAL_OWNER, roots: { cwd: process.cwd() },
      id: "env",
      commandEnv: env,
    });
    const run = await executor.exec({
      command: 'echo "[$SF_TEST_HOST_ONLY][$DECLARED_TOKEN]"',
      timeoutMs: 10_000,
    });
    expect(run.stdout.trim()).toBe("[][granted]");
  });
});

describe("workerFallbackReason", () => {
  const base = { pipelineAgent: undefined, projectRoot: process.cwd() };

  it("keeps a Pi stage in the Host", async () => {
    const stage = { model: "anthropic/claude-sonnet-4-5" };
    expect(await workerFallbackReason("inprocess", { ...base, stage })).toBeUndefined();
    expect(await stageRunsInWorker("inprocess", { ...base, stage })).toBe(false);
  });

  it("sends cursor models and the Claude backend to the worker", async () => {
    expect(
      await stageRunsInWorker("inprocess", { ...base, stage: { model: "cursor/composer-2" } }),
    ).toBe(true);
    expect(
      await stageRunsInWorker("inprocess", {
        ...base,
        pipelineAgent: "claude",
        stage: { model: "anthropic/claude-sonnet-4-5" },
      }),
    ).toBe(true);
  });

  it("process mode always uses the worker", async () => {
    expect(
      await stageRunsInWorker("process", { ...base, stage: { model: "anthropic/x" } }),
    ).toBe(true);
  });
});

describe("stage MCP servers resolve against the curated environment", () => {
  let home: string;
  let root: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    prevHome = process.env.STAGEFLOW_HOME;
    home = await mkdtemp(path.join(tmpdir(), "sf-inproc-mcp-home-"));
    root = await mkdtemp(path.join(tmpdir(), "sf-inproc-mcp-root-"));
    process.env.STAGEFLOW_HOME = home;
    resetGlobalStageflowHomeForTests();
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.STAGEFLOW_HOME;
    else process.env.STAGEFLOW_HOME = prevHome;
    resetGlobalStageflowHomeForTests();
    await rm(home, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  const { env } = buildInprocessStageEnv({
    hostEnv,
    owner: LOCAL_OWNER,
    grants,
    binding: { env: {}, kind: "unbound" },
  });

  it("cannot read a Host variable that is not on the allowlist", async () => {
    await runWithOwner(LOCAL_OWNER, async () => {
      await saveHostMcpServer("api", { url: "https://api.test/mcp", headers: { "X-Key": "${SF_TEST_HOST_ONLY}" } }, home);
      await expect(
        resolveStageMcpServers({ projectRoot: root, allowlist: ["api"], env, scope: { kind: "stage", secrets: [] } }),
      ).rejects.toMatchObject({ code: "unresolved_var" });
    });
  });

  it("reads a declared secret", async () => {
    await runWithOwner(LOCAL_OWNER, async () => {
      await saveHostMcpServer("api", { url: "https://api.test/mcp", headers: { "X-Key": "${DECLARED_TOKEN}" } }, home);
      const servers = await resolveStageMcpServers({
        projectRoot: root,
        allowlist: ["api"],
        env,
        scope: { kind: "stage", secrets: [] },
      });
      expect((servers.api?.headers as Record<string, string>)["X-Key"]).toBe("granted");
    });
  });
});
