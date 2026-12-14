import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { BROWSER_OWNER_FILENAME, writeSessionOwner } from "../src/browser/browserTeardown.js";
import { defaultSocketRoot } from "../src/browser/localBrowserHost.js";
import { createLocalProfileLock } from "../src/browser/localProfileLock.js";
import { createHost, type StageflowHost } from "../src/host/index.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { MemoryRunStore } from "../src/runstore/memoryRunStore.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function start(options: Parameters<typeof createHost>[0], uiDir: string): Promise<StageflowHost> {
  const host = await createHost({
    agent: scriptedFakeAgent([]),
    cwd: FIXTURES_ROOT,
    rootDir: FIXTURES_ROOT,
    listen: { port: 0 },
    uiDistDir: uiDir,
    ...options,
  });
  cleanups.push(() => host.close());
  return host;
}

/** An `agent-browser` that records its calls; `close` removes the session socket, as the real daemon does. */
async function fakeAgentBrowser(): Promise<{ bin: string; calls: () => Promise<string[]> }> {
  const bin = await scratch("sf-sweep-bin-");
  const log = path.join(bin, "calls.log");
  await writeFile(
    path.join(bin, "agent-browser"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${log}`,
      `if [ "$1" = close ]; then rm -f "$AGENT_BROWSER_SOCKET_DIR/$AGENT_BROWSER_SESSION.sock"; fi`,
      "",
    ].join("\n"),
  );
  await chmod(path.join(bin, "agent-browser"), 0o755);
  return {
    bin,
    calls: async () => (existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : []),
  };
}

describe("a Host on injected stores beside a local Host", () => {
  it("leaves the local Host's live browser session and profile lock alone", async () => {
    const fake = await fakeAgentBrowser();
    await withEnv({ PATH: `${fake.bin}${path.delimiter}${process.env.PATH ?? ""}` }, async () => {
      const ui = path.join(await scratch("sf-sweep-ui-"), "no-ui");
      const local = await start({}, ui);
      const created = await local.store.createRun({
        pipelineId: "p",
        taskYaml: "id: t\n",
        owner: LOCAL_OWNER,
        status: "running",
      });
      const runId = created.runId;

      const suffix = randomBytes(4).toString("hex");
      const session = `sf-embed-${suffix}`;
      const socketDir = path.join(defaultSocketRoot(process.platform), `embed-${suffix}`);
      await mkdir(socketDir, { recursive: true, mode: 0o700 });
      cleanups.push(() => rm(socketDir, { recursive: true, force: true }));
      await writeFile(path.join(socketDir, `${session}.sock`), "");
      await writeSessionOwner({
        runId,
        stageId: "browse",
        runDir: await scratch("sf-sweep-run-"),
        env: { AGENT_BROWSER_SESSION: session, AGENT_BROWSER_SOCKET_DIR: socketDir },
      });

      const key = { scope: "local", name: `embed-${suffix}` };
      const locks = createLocalProfileLock();
      const held = await locks.acquire(key, { runId, stageId: "browse" });
      expect(held.status).toBe("acquired");
      if (held.status === "acquired") cleanups.push(() => held.release());

      const embedded = await start(
        { stores: { run: new MemoryRunStore({ workspaceRoot: await scratch("sf-sweep-ws-") }) } },
        ui,
      );

      expect(await fake.calls()).not.toContain("close");
      expect(existsSync(path.join(socketDir, `${session}.sock`))).toBe(true);
      expect(existsSync(path.join(socketDir, BROWSER_OWNER_FILENAME))).toBe(true);
      expect(await locks.holder(key)).toEqual({ runId, stageId: "browse" });

      // Control: the sweep the injected Host used to run at boot does take them for orphans.
      await embedded.manager.sweepBrowserSessions();
      expect(await fake.calls()).toContain("close");
      expect(existsSync(path.join(socketDir, BROWSER_OWNER_FILENAME))).toBe(false);
      expect(await locks.holder(key)).toBeUndefined();
    });
  });
});
