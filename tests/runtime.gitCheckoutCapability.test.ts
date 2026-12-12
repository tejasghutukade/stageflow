import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createGitCheckoutCapability } from "../src/runtime/gitCheckoutCapability.js";
import { createContainerToolExecutor } from "../src/toolExecutor/container.js";
import { createLocalToolExecutor } from "../src/toolExecutor/local.js";

const roots: string[] = [];

function git(root: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", root, ...args], (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-checkout-capability-"));
  roots.push(root);
  return root;
}

function hostCheckout(root: string) {
  return createGitCheckoutCapability(
    createLocalToolExecutor({ workspace: { owner: LOCAL_OWNER, id: "test", root } }),
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("createGitCheckoutCapability", () => {
  it("reports only changes made after its baseline, including untracked files", async () => {
    const root = await tempRoot();
    await git(root, ["init"]);
    await writeFile(path.join(root, "tracked.txt"), "before\n");
    await writeFile(path.join(root, "preexisting.txt"), "already here\n");
    await git(root, ["add", "tracked.txt"]);

    const checkout = hostCheckout(root);
    const before = await checkout.capture();
    await writeFile(path.join(root, "tracked.txt"), "after\n");
    await writeFile(path.join(root, "new.txt"), "new\n");
    await rm(path.join(root, "preexisting.txt"));

    await expect(checkout.changesSince(before)).resolves.toEqual([
      { path: "new.txt", status: "untracked" },
      { path: "preexisting.txt", status: "deleted" },
      { path: "tracked.txt", status: "modified" },
    ]);
  });

  it("keeps the fingerprint format earlier baselines were stored in", async () => {
    const root = await tempRoot();
    await git(root, ["init"]);
    await writeFile(path.join(root, "a.txt"), "hello\n");
    await symlink("a.txt", path.join(root, "link"));
    await writeFile(path.join(root, ".gitignore"), "ignored.txt\n");
    await writeFile(path.join(root, "ignored.txt"), "skip\n");
    await git(root, ["add", "a.txt", "link"]);

    const snapshot = await hostCheckout(root).capture();
    expect(snapshot.entries).toEqual([
      { path: ".gitignore", fingerprint: `untracked:file:${sha256("ignored.txt\n")}` },
      { path: "a.txt", fingerprint: `tracked:file:${sha256("hello\n")}` },
      { path: "link", fingerprint: `tracked:link:${sha256("a.txt")}` },
    ]);
  });

  it("handles names with spaces, newlines and a leading dash", async () => {
    const root = await tempRoot();
    await git(root, ["init"]);
    await mkdir(path.join(root, "dir with space"));
    await writeFile(path.join(root, "dir with space", "-dash.txt"), "one\n");
    await writeFile(path.join(root, "line\nbreak.txt"), "two\n");

    const checkout = hostCheckout(root);
    const before = await checkout.capture();
    expect(before.entries.map((entry) => entry.path)).toEqual([
      "dir with space/-dash.txt",
      "line\nbreak.txt",
    ]);
    await writeFile(path.join(root, "dir with space", "-dash.txt"), "changed\n");
    await expect(checkout.changesSince(before)).resolves.toEqual([
      { path: "dir with space/-dash.txt", status: "modified" },
    ]);
  });

  it("fails instead of reporting deletions when git cannot list the index", async () => {
    const root = await tempRoot();
    await git(root, ["init"]);
    await writeFile(path.join(root, "a.txt"), "a\n");
    await git(root, ["add", "a.txt"]);
    const checkout = hostCheckout(root);
    const before = await checkout.capture();
    await writeFile(path.join(root, ".git", "index"), "not an index");
    await expect(checkout.changesSince(before)).rejects.toThrow(/index/i);
  });

  it("reads a stored baseline that recorded mode and size for other paths", async () => {
    const root = await tempRoot();
    await git(root, ["init"]);
    await writeFile(path.join(root, "x"), "x\n");
    await git(root, ["add", "x"]);
    await rm(path.join(root, "x"));
    await mkdir(path.join(root, "x"));
    const checkout = hostCheckout(root);
    expect((await checkout.capture()).entries).toEqual([{ path: "x", fingerprint: "tracked:other" }]);
    await expect(
      checkout.changesSince({ entries: [{ path: "x", fingerprint: "tracked:other:16877:64" }] }),
    ).resolves.toEqual([]);
  });

  it("fails when the root is not a git checkout", async () => {
    const root = await tempRoot();
    await expect(hostCheckout(root).capture()).rejects.toThrow(/not a git repository/i);
  });

  it("captures through a container executor, not a Host process", async () => {
    const execute = vi.fn(async (_params: { command: string }) => ({
      stdout: "T\0a.txt\0f\0\0U\0b.txt\0l\0a.txt\0\0" + `${"1".repeat(64)} \n`,
      stderr: "",
      exitCode: 0,
    }));
    const checkout = createGitCheckoutCapability(
      createContainerToolExecutor({
        workspace: { owner: LOCAL_OWNER, id: "c", root: "/workspace/checkout" },
        containerName: "stage-box",
        execute,
      }),
    );
    const snapshot = await checkout.capture();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0].command).toContain("git ls-files -z");
    expect(snapshot.entries.map((entry) => entry.path)).toEqual(["a.txt", "b.txt"]);
    expect(snapshot.entries[0]?.fingerprint).toBe(`tracked:file:${"1".repeat(64)}`);
  });
});
