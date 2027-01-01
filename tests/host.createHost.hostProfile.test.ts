import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import type { HostProfile } from "../src/host/index.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, BOB, caller, project, resolveOwner, runCleanups, startHost } from "./helpers/multiOwnerHost.js";

afterEach(async () => {
  await runCleanups();
  vi.restoreAllMocks();
});

async function host(hostProfile?: (owner: { id: string }) => unknown) {
  return startHost(await project("sf-profile-"), new MemoryAgentStore(), new MemoryTimerStore(), {
    resolveOwner,
    ...(hostProfile ? { hostProfile: hostProfile as (owner: { id: string }) => HostProfile | undefined } : {}),
  });
}

describe("createHost({ hostProfile })", () => {
  it("reports each owner its own profile, with only the known fields", async () => {
    const started = await host(async (owner) => ({
      workspaceName: `  ${owner.id} workspace `,
      mcpUrl: `https://mcp.example.com/${owner.id}/mcp`,
      links: { help: "https://example.com/help", ...(owner.id === "alice" ? { people: "https://example.com/people" } : {}), other: "https://example.com/x" },
      title: "not a field",
    }));
    const alice = await caller(started, ALICE)("GET", "/api/host-info");
    expect(alice.status).toBe(200);
    expect(alice.body.profile).toEqual({
      workspaceName: "alice workspace",
      mcpUrl: "https://mcp.example.com/alice/mcp",
      links: { help: "https://example.com/help", people: "https://example.com/people" },
    });
    const bob = await caller(started, BOB)("GET", "/api/host-info");
    expect(bob.body.profile).toEqual({
      workspaceName: "bob workspace",
      mcpUrl: "https://mcp.example.com/bob/mcp",
      links: { help: "https://example.com/help" },
    });
  });

  it("leaves out every address that is not an absolute https URL without credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = await host(() => ({
      workspaceName: "   ",
      mcpUrl: "http://example.com/mcp",
      links: {
        help: "/help",
        signIn: "//example.com/in",
        signOut: "javascript:alert(1)",
        people: "https:example.com",
        usage: "https://user:secret@example.com/usage",
        apiKeys: "https://example.com/a b",
      },
    }));
    const answer = await caller(started, ALICE)("GET", "/api/host-info");
    expect(answer.body.profile).toEqual({});
    expect(warn).toHaveBeenCalledTimes(7);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("secret");
  });

  it("still answers host-info when the resolver throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = await host(() => {
      throw new Error("down");
    });
    const answer = await caller(started, ALICE)("GET", "/api/host-info");
    expect(answer.status).toBe(200);
    expect(answer.body.profile).toEqual({});
    expect(answer.body.capabilities.length).toBeGreaterThan(0);
  });

  it("reports no profile without the option", async () => {
    const answer = await caller(await host(), ALICE)("GET", "/api/host-info");
    expect(answer.status).toBe(200);
    expect(answer.body).not.toHaveProperty("profile");
  });
});
