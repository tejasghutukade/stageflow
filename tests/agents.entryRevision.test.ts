import { afterEach, describe, expect, it } from "vitest";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { SqliteRevisionStore } from "../src/runstore/sqlite/revisionStore.js";
import { agentProjectKey } from "../src/agents/store.js";
import { consumerSessionCurrent, isPinnedSession } from "../src/agents/service.js";
import { agentInput, agentsFixture, type AgentsFixture } from "./helpers/agentsHarness.js";

const fixtures: AgentsFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function setup(overrides: Record<string, unknown>) {
  const fixture = await agentsFixture();
  fixtures.push(fixture);
  const { service, project, connection } = fixture;
  await service.create(project, agentInput("helper", overrides), { source: "console" });
  await service.setEnabled(project, "helper", true, { source: "console" });
  const first = (await service.get(project, "helper")).agent.revision;
  const publish = (channel: string, revision: number) =>
    new SqliteRevisionStore(connection).setChannel(
      LOCAL_OWNER,
      { kind: "agent", projectKey: agentProjectKey(project), agentId: "helper" },
      channel,
      revision,
    );
  const saveNewRevision = async () => {
    const detail = await service.get(project, "helper");
    await service.save(
      project,
      "helper",
      { baseRevision: detail.agent.revision, definition: { ...detail.definition, instructions: "Be brief." } },
      { source: "console" },
    );
    return (await service.get(project, "helper")).agent.revision;
  };
  return { ...fixture, first, publish, saveNewRevision };
}

describe("agent entry points on a revision or channel", () => {
  it("a schedule on a channel keeps opening sessions on the published revision after a new revision is saved", async () => {
    const s = await setup({ schedule: { cron: "0 9 * * *", channel: "stable" } });
    await s.publish("stable", s.first);
    const second = await s.saveNewRevision();
    expect(second).toBeGreaterThan(s.first);

    const scheduled = await s.service.openSession(s.project, "helper", { source: "schedule" });
    expect(scheduled.revision).toBe(s.first);
    const console = await s.service.openSession(s.project, "helper", { source: "console" });
    expect(console.revision).toBe(second);

    await s.publish("stable", second);
    expect((await s.service.openSession(s.project, "helper", { source: "schedule" })).revision).toBe(second);
  });

  it("refuses to open a session on a channel that was never published", async () => {
    const s = await setup({ schedule: { cron: "0 9 * * *", channel: "stable" } });
    await expect(s.service.openSession(s.project, "helper", { source: "schedule" })).rejects.toMatchObject({
      code: "agent.revision_not_found",
    });
  });

  it("pins web chat to a revision number, and a disabled agent stays off", async () => {
    const s = await setup({ web_chat: { enabled: true, revision: 1 } });
    const second = await s.saveNewRevision();
    expect(second).toBeGreaterThan(1);
    expect((await s.service.openSession(s.project, "helper", { source: "web_public" })).revision).toBe(1);
    expect(await s.service.entryRevision(s.project, "helper", "web_chat")).toBe(1);
    expect(await s.service.entryRevision(s.project, "helper", "none")).toBe(second);

    await s.service.setEnabled(s.project, "helper", false, { source: "console" });
    await expect(s.service.openSession(s.project, "helper", { source: "web_public" })).rejects.toMatchObject({ code: "agent.disabled" });
  });

  it("opens inbound channel sessions on the channel block's revision", async () => {
    const s = await setup({ channel: { connection_id: "inbox", allow_from: ["*"], channel: "stable" } });
    await s.publish("stable", s.first);
    await s.saveNewRevision();
    const received = await s.service.receive(s.project, {
      provider: "agentmail",
      connectionId: "inbox",
      eventId: "e1",
      threadId: "t1",
      text: "hi",
      from: "jane@x.com",
    });
    expect((await s.service.getSession(s.project, received.sessionId)).session.revision).toBe(s.first);
  });

  it("follows the current revision with no pin or with channel latest", async () => {
    const s = await setup({ schedule: { cron: "0 9 * * *", channel: "latest" } });
    const second = await s.saveNewRevision();
    expect((await s.service.openSession(s.project, "helper", { source: "schedule" })).revision).toBe(second);
  });

  it("rejects an entry block that sets both revision and channel", () => {
    const base = { id: "helper", name: "Helper", instructions: "x" };
    expect(parseAgentDefinition({ ...base, schedule: { cron: "0 9 * * *", revision: 1, channel: "stable" } }).ok).toBe(false);
    expect(parseAgentDefinition({ ...base, web_chat: { revision: 1, channel: "stable" } }).ok).toBe(false);
    expect(parseAgentDefinition({ ...base, channel: { connection_id: "i", revision: 1, channel: "stable" } }).ok).toBe(false);
    expect(parseAgentDefinition({ ...base, web_chat: { channel: "stable" } }).ok).toBe(true);
  });
});

describe("pinned entry points follow the current revision's access", () => {
  it("refuses an inbound session when the pinned revision has tools and the current channel is open to anyone", async () => {
    // Revision 1: restricted senders, with tools. Revision 2: open to anyone, no tools, channel pinned to stable = 1.
    const s = await setup({
      tools: { builtin: ["read"] },
      channel: { connection_id: "inbox", allow_from: ["jane@x.com"], channel: "stable" },
    });
    await s.publish("stable", s.first);
    const detail = await s.service.get(s.project, "helper");
    await s.service.save(
      s.project,
      "helper",
      {
        baseRevision: detail.agent.revision,
        definition: { ...detail.definition, tools: { builtin: [] }, channel: { connection_id: "inbox", allow_from: ["*"], channel: "stable" } },
      },
      { source: "console" },
    );
    await expect(
      s.service.receive(s.project, { provider: "agentmail", connectionId: "inbox", eventId: "e1", threadId: "t1", text: "hi", from: "anyone@y.com" }),
    ).rejects.toMatchObject({ code: "agent.channel_open_with_tools" });
  });

  it("records the current revision a pinned session opened under", async () => {
    const s = await setup({ schedule: { cron: "0 9 * * *", channel: "stable" } });
    await s.publish("stable", s.first);
    const second = await s.saveNewRevision();
    const session = await s.service.openSession(s.project, "helper", { source: "schedule" });
    expect(session).toMatchObject({ revision: s.first, currentRevisionAtOpen: second });
    expect((await s.service.getSession(s.project, session.id)).session.currentRevisionAtOpen).toBe(second);
  });
});

describe("consumerSessionCurrent", () => {
  it("ends delivery when the current revision moves, even if the pin did not", () => {
    const pinned = { revision: 1, currentRevisionAtOpen: 3 };
    expect(consumerSessionCurrent(pinned, 3, 1)).toBe(true);
    expect(consumerSessionCurrent(pinned, 4, 1)).toBe(false);
    expect(consumerSessionCurrent(pinned, 3, 2)).toBe(false);
    expect(consumerSessionCurrent(pinned, 3, Number.NaN)).toBe(false);
  });

  it("keeps the old rule for unpinned sessions and sessions from before pins", () => {
    expect(consumerSessionCurrent({ revision: 2 }, 2, 2)).toBe(true);
    expect(consumerSessionCurrent({ revision: 2 }, 3, 3)).toBe(false);
    expect(consumerSessionCurrent({ revision: 2, currentRevisionAtOpen: 2 }, 3, 3)).toBe(false);
    expect(isPinnedSession({ revision: 2 })).toBe(false);
    expect(isPinnedSession({ revision: 1, currentRevisionAtOpen: 2 })).toBe(true);
  });
});
