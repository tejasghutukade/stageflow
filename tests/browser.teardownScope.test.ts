import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { teardownRunBrowsers } from "../src/browser/browserTeardown.js";
import type { BrowserRunner, StageBrowserSupport } from "../src/browser/browserHost.js";
import { createInMemoryProfileStore } from "../src/browser/memoryProfileStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "sf-teardown-scope-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeAnchor(runDir: string, name: string): Promise<void> {
  const dir = path.join(runDir, "browser", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "anchor.json"),
    JSON.stringify({
      cdpAddress: `ws://127.0.0.1:41000/${name}`,
      anchorEnv: { AGENT_BROWSER_SESSION: `anchor-${name}` },
      runId: "run-1",
      profile: name,
      scope: LOCAL_OWNER.id,
    }),
  );
}

describe("teardownRunBrowsers scope", () => {
  it("a release that fails halfway still closes the remaining anchors", async () => {
    const runDir = path.join(root, "run");
    await writeAnchor(runDir, "a");
    await writeAnchor(runDir, "b");
    const closed: string[] = [];
    const released: string[] = [];
    const runner: BrowserRunner = async (args, env) => {
      if (args[0] === "close") closed.push(env.AGENT_BROWSER_SESSION ?? "");
      return { code: 0, stdout: "" };
    };
    const support = {
      host: {
        releaseProfileBrowser: async (input: { profile: string }) => {
          released.push(input.profile);
          if (input.profile === "a") throw new Error("release failed");
        },
      },
      profiles: createInMemoryProfileStore(),
      runner,
    } as unknown as StageBrowserSupport;

    await teardownRunBrowsers(support, { runId: "run-1", runDir });

    expect(closed).toEqual(["anchor-a", "anchor-b"]);
    expect(released).toEqual(["a", "b"]);
  });

  it("closes anchors once with only unset and not at all when only is set", async () => {
    const runDir = path.join(root, "run2");
    await writeAnchor(runDir, "a");
    const closed: string[] = [];
    const runner: BrowserRunner = async (args, env) => {
      if (args[0] === "close") closed.push(env.AGENT_BROWSER_SESSION ?? "");
      return { code: 0, stdout: "" };
    };
    const support = {
      host: {},
      profiles: createInMemoryProfileStore(),
      runner,
    } as unknown as StageBrowserSupport;

    await teardownRunBrowsers(support, { runId: "run-1", runDir }, () => true);
    expect(closed).toEqual([]);
    await teardownRunBrowsers(support, { runId: "run-1", runDir });
    expect(closed).toEqual(["anchor-a"]);
  });
});
