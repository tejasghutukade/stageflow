import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerChannelServices } from "../src/channels/ownerChannels.js";
import { registerChannelProvider, unregisterChannelProvider } from "../src/channels/providers.js";
import { ownerConnectionsFile } from "../src/channels/registry.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { globalCredentialRoot, globalStageflowHome } from "../src/project/globalHome.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { createFileSecretSource } from "../src/secrets/fileSecretSource.js";
import { fakeChannelProvider } from "./fixtures/fakeChannelProvider.js";

const ALICE = ownerScope("alice");
const BOB = ownerScope("bob");
const dirs: string[] = [];
const open: OwnerChannelServices[] = [];

afterEach(async () => {
  for (const services of open.splice(0)) await services.stop();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  for (const owner of [ALICE, BOB]) await rm(path.dirname(ownerConnectionsFile(owner)), { recursive: true, force: true });
  unregisterChannelProvider("fake");
});

async function setup() {
  registerChannelProvider(fakeChannelProvider());
  const cwd = await mkdtemp(path.join(tmpdir(), "sf-owner-channels-"));
  dirs.push(cwd);
  await writeFile(path.join(cwd, "connections.yaml"), "version: 1\nconnections:\n  - id: local-box\n    provider: fake\n    config: { inbox: l }\n    secrets: { token: env:LOCAL_BOX_TOKEN }\n");
  const services = new OwnerChannelServices({
    hostOwner: LOCAL_OWNER,
    cwd,
    secretSource: createFileSecretSource({ credentialRoot: globalCredentialRoot(), home: globalStageflowHome() }),
  });
  open.push(services);
  return { cwd, services };
}

const box = (token: string) => ({ provider: "fake", id: "box", config: { inbox: "a" }, secrets: { token } });

describe("OwnerChannelServices", () => {
  it("acts for the current owner, and keeps each owner's connections and secrets apart", async () => {
    const { services } = await setup();
    await runWithOwner(ALICE, () => services.create(box("alice-token")));
    await runWithOwner(BOB, () => services.create(box("bob-token")));
    expect((await services.list()).connections.map((c) => c.id)).toEqual(["local-box"]);
    expect((await runWithOwner(ALICE, () => services.list())).connections.map((c) => c.id)).toEqual(["box"]);
    expect((await services.hostFor(ALICE)!.registry.resolve("box")).secrets.token).toBe("alice-token");
    expect((await services.hostFor(BOB)!.registry.resolve("box")).secrets.token).toBe("bob-token");
    expect(await readFile(ownerConnectionsFile(ALICE), "utf8")).not.toContain("alice-token");
    // Another owner's host serves all its projects; the local owner's stays on its project.
    expect(services.hostFor(ALICE)!.ownerWide).toBe(true);
    expect(services.hostFor(LOCAL_OWNER)!.ownerWide).toBe(false);
    await expect(services.hostFor(ALICE)!.registry.resolve("local-box")).rejects.toThrow();
  });

  it("gives a stage of another owner that owner's connections in any project", async () => {
    const { services } = await setup();
    await runWithOwner(ALICE, () => services.create(box("alice-token")));
    const launcher = new StageProcessLauncher({ channelHost: (owner) => services.hostFor(owner) });
    const elsewhere = await mkdtemp(path.join(tmpdir(), "sf-owner-channels-run-"));
    dirs.push(elsewhere);
    await writeFile(path.join(elsewhere, "connections.yaml"), "version: 1\nconnections:\n  - id: box\n    provider: fake\n    config: { inbox: z }\n    secrets: { token: env:HOST_TOKEN }\n");
    const hostFor = (launcher as unknown as { channelHostForCwd(cwd: string, owner: typeof ALICE): { registry: { resolve(id: string): Promise<{ config: unknown }> } } }).channelHostForCwd.bind(launcher);
    // Alice's stage in a project with its own connections.yaml still reads Alice's.
    expect((await hostFor(elsewhere, ALICE).registry.resolve("box")).config).toEqual({ inbox: "a" });
    await launcher.stopChannelHosts();
  });
});
