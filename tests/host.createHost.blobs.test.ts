import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { parseBlobKey } from "../src/blobs/blobKey.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { runRunCommand } from "../src/cli/runCommand.js";
import { createHost, type StageflowHost } from "../src/host/index.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome } from "../src/project/globalHome.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";
import { alreadyUp } from "./helpers/testInProcessService.js";

const CONSOLE_MARKER = "stageflow-console-test-page";

let host: StageflowHost;
let blobs: MemoryBlobStore;
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "sf-host-blobs-"));
  const uiDistDir = path.join(scratch, "ui");
  await mkdir(uiDistDir, { recursive: true });
  await writeFile(path.join(uiDistDir, "index.html"), `<!doctype html><title>${CONSOLE_MARKER}</title>`);
  blobs = new MemoryBlobStore();
  host = await createHost({
    blobs,
    agent: scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("clarify") }]),
    cwd: FIXTURES_ROOT,
    rootDir: FIXTURES_ROOT,
    listen: { port: 0 },
    uiDistDir,
  });
}, 60_000);

afterAll(async () => {
  await host?.close();
  await rm(scratch, { recursive: true, force: true });
});

function requestWithHost(url: string, hostHeader: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers: { host: hostHeader } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("createHost with only blobs injected", () => {
  it("serves the console page and refuses a foreign Host header", async () => {
    const page = await fetch(`${host.url}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(CONSOLE_MARKER);
    expect(await requestWithHost(`${host.url}/api/runs`, "evil.example")).toBe(403);
  });

  it("serves /mcp", async () => {
    const init = await fetch(host.mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "embed-test", version: "0" } },
      }),
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeTruthy();
    expect(await init.text()).toContain("serverInfo");
  });

  it("runs `sf run` against it on the local SQLite run store", async () => {
    const lines: string[] = [];
    const code = await runRunCommand(["--task", SAMPLE_TASK, "--pipeline", SINGLE_PIPELINE, "--json"], {
      cwd: FIXTURES_ROOT,
      hostBaseUrl: host.url,
      ensureService: alreadyUp,
      readyCheck: async () => ({ ok: true, checks: [] }),
      io: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
    });
    expect(code, lines.join("\n")).toBe(0);
    const runs = await host.store.listRuns(LOCAL_OWNER);
    expect(runs.some((run) => run.status === "succeeded")).toBe(true);
    expect((await readdir(globalStageflowHome())).some((name) => name === "state.db")).toBe(true);
  });

  it("keeps published artifact content in the injected blob store", async () => {
    await host.store.ensureProject(LOCAL_OWNER, FIXTURES_ROOT);
    const published = await fetch(`${host.url}/api/artifacts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        owner: { kind: "stage", pipeline: "sales", stage: "summarize" },
        project_root: FIXTURES_ROOT,
        id: "blob-note",
        kind: "static.markdown",
        title: "Blob note",
        content: "# kept in memory",
      }),
    });
    expect(published.status, await published.clone().text()).toBe(200);
    const stored = await blobs.list(LOCAL_OWNER, parseBlobKey("artifacts"));
    expect(stored.keys.length).toBeGreaterThan(0);
    const onDisk = await readdir(path.join(globalStageflowHome(), "artifacts")).catch(() => [] as string[]);
    expect(onDisk).toEqual([]);
    const content = await fetch(
      `${host.url}/api/artifacts/${encodeURIComponent("stage:sales:summarize")}/blob-note/content?project_root=${encodeURIComponent(FIXTURES_ROOT)}`,
    );
    expect(content.status).toBe(200);
    expect(await content.text()).toContain("kept in memory");
  });
});
