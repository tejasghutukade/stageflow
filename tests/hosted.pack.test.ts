import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");

const typeCheck = [
  path.join(repoRoot, "node_modules", "typescript", "bin", "tsc"),
  "--noEmit",
  "--strict",
  "--skipLibCheck",
  "--module",
  "nodenext",
  "--moduleResolution",
  "nodenext",
  "--target",
  "es2022",
  "--types",
  "node",
  "--typeRoots",
  path.join(repoRoot, "node_modules", "@types"),
];

describe("packed stageflow package", () => {
  let packDir = "";
  let consumer = "";

  beforeAll(async () => {
    await execFileAsync("npm", ["run", "build"], { cwd: repoRoot });
    packDir = await mkdtemp(path.join(tmpdir(), "sf-pack-"));
    const { stdout } = await execFileAsync(
      "npm",
      ["pack", "--json", "--pack-destination", packDir],
      { cwd: repoRoot },
    );
    const packed = JSON.parse(stdout) as Array<{ filename: string }>;
    const tarball = path.join(packDir, packed[0]?.filename ?? "");
    consumer = path.join(packDir, "consumer");
    await mkdir(consumer);
    await writeFile(
      path.join(consumer, "package.json"),
      JSON.stringify({ name: "hosted-consumer", private: true, type: "module" }),
    );
    await execFileAsync("npm", ["install", tarball], { cwd: consumer });
  }, 360_000);

  afterAll(async () => {
    if (packDir) await rm(packDir, { recursive: true, force: true });
  }, 120_000);

  it(
    "imports the hosted runtime from the package root",
    async () => {
      const script = `
          import { readFileSync } from "node:fs";
          import path from "node:path";
          import { pathToFileURL, fileURLToPath } from "node:url";
          import { configurePiProviderApiKey, createHostedRuntime, createPiStagePort, HostedRuntimeError } from "stageflow";
          if (typeof createHostedRuntime !== "function") process.exit(1);
          if (typeof HostedRuntimeError !== "function") process.exit(2);
          if (typeof createPiStagePort !== "function") process.exit(3);
          if (typeof configurePiProviderApiKey !== "function") process.exit(4);
          const root = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("stageflow"))), "..");
          const file = path.join(root, "dist/sandbox-libs/chartjs@4.6.2/chart.umd.min.js");
          const bytes = readFileSync(file);
          if (bytes.length < 1000) process.exit(5);
          const { startSandboxListener } = await import(pathToFileURL(path.join(root, "dist/server/sandboxListener.js")).href);
          const listener = await startSandboxListener({
            consoleOrigins: ["http://127.0.0.1:9"],
            hostPort: 47000,
            listenHost: "127.0.0.1",
            env: {},
          });
          if (!listener.origin) process.exit(6);
          const response = await fetch(listener.origin + "/libs/chartjs@4.6.2/chart.umd.min.js");
          const served = Buffer.from(await response.arrayBuffer());
          await listener.close();
          if (response.status !== 200 || response.headers.get("access-control-allow-origin") !== "*") process.exit(7);
          if (!served.equals(bytes)) process.exit(8);
        `;
      await execFileAsync("node", ["--input-type=module", "-e", script], {
        cwd: consumer,
      });
    },
    180_000,
  );

  it(
    "imports stageflow/kernel and runs a stageflow/conformance suite",
    async () => {
      // Without vitest installed: the kernel entry must load on its own.
      const kernelScript = `
          import { MemoryBlobStore, ownerScope, LOCAL_OWNER, parseBlobKey } from "stageflow/kernel";
          if (typeof MemoryBlobStore !== "function") process.exit(1);
          if (ownerScope("local").id !== LOCAL_OWNER.id) process.exit(2);
          if (parseBlobKey("artifacts/a.txt") !== "artifacts/a.txt") process.exit(3);
          const { indexedExpiresAt, stampIndexedExpiresAt, retentionWindowsFromEnv, DEFAULT_RETENTION_WINDOWS } = await import("stageflow/kernel");
          if (typeof stampIndexedExpiresAt !== "function") process.exit(4);
          const purge = retentionWindowsFromEnv({}).succeeded.purgeMs;
          if (purge !== DEFAULT_RETENTION_WINDOWS.succeeded.purgeMs) process.exit(5);
          if (indexedExpiresAt("succeeded", "2026-01-01T00:00:00.000Z", {}) !== new Date(Date.parse("2026-01-01T00:00:00.000Z") + purge).toISOString()) process.exit(6);
          const kernel = await import("stageflow/kernel");
          if (kernel.revisionStorageFailed().code !== "revision.storage_failed") process.exit(7);
          if (kernel.compareChannelNames("a-1", "a1") !== -1) process.exit(8);
          if (new kernel.EvalStoreError("EVAL_RUN_NOT_FOUND", "x").code !== "EVAL_RUN_NOT_FOUND") process.exit(9);
          if (kernel.BUCKET_TAG_PREFIX !== "bucket:" || kernel.EVAL_LIMITS.repeats.min !== 1) process.exit(10);
        `;
      await execFileAsync("node", ["--input-type=module", "-e", kernelScript], { cwd: consumer });
      await writeFile(
        path.join(consumer, "kernel-types.ts"),
        `import {
  DEFAULT_RETENTION_WINDOWS,
  indexedExpiresAt,
  retentionWindowsFromEnv,
  stampIndexedExpiresAt,
  type ArtifactStorePort,
  type EvalErrorCode,
  type EvalStorePort,
  type OwnerScope,
  type RetentionWindows,
  type SuggestionInput,
  type SuggestionRow,
} from "stageflow/kernel";
const windows: RetentionWindows = retentionWindowsFromEnv({});
const purge: number = DEFAULT_RETENTION_WINDOWS.failed.purgeMs + windows.failed.purgeMs;
const expires: string | null = indexedExpiresAt("failed", "2026-01-01T00:00:00.000Z", {});
export async function stamp(store: ArtifactStorePort, owner: OwnerScope): Promise<void> {
  await stampIndexedExpiresAt(store, owner, "r1", "failed", "2026-01-01T00:00:00.000Z", {});
}
export function upsert(store: EvalStorePort, owner: OwnerScope, inputs: SuggestionInput[]): Promise<SuggestionRow[]> {
  return store.upsertEvalSuggestions(owner, "er_1", inputs);
}
const code: EvalErrorCode = "EVAL_RUN_NOT_FOUND";
export { purge, expires, code };
`,
      );
      await execFileAsync(
        "node",
        [...typeCheck, "kernel-types.ts"],
        { cwd: consumer },
      );
      const hostScript = `
          import { createHost, CreateHostError } from "stageflow/host";
          if (typeof createHost !== "function") process.exit(1);
          if (typeof CreateHostError !== "function") process.exit(2);
        `;
      await execFileAsync("node", ["--input-type=module", "-e", hostScript], { cwd: consumer });

      const rootPkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
        devDependencies: Record<string, string>;
      };
      await execFileAsync("npm", ["install", `vitest@${rootPkg.devDependencies.vitest}`], { cwd: consumer });
      await writeFile(
        path.join(consumer, "blob.conformance.test.mjs"),
        `import { MemoryBlobStore } from "stageflow/kernel";
import { defineBlobStoreConformance } from "stageflow/conformance";
defineBlobStoreConformance("packed memory", () => new MemoryBlobStore());
`,
      );
      await execFileAsync("npx", ["vitest", "run", "blob.conformance.test.mjs"], { cwd: consumer });

      // An identity store written against the public entry points only: it must type-check and pass here too.
      const outsideStore = "identity.outsideStore.test.ts";
      await copyFile(path.join(repoRoot, "tests", outsideStore), path.join(consumer, outsideStore));
      await execFileAsync("node", [...typeCheck, outsideStore], { cwd: consumer });
      await execFileAsync("npx", ["vitest", "run", outsideStore], { cwd: consumer });
    },
    240_000,
  );
});
