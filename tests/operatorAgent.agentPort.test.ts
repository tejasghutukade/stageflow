import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { AGENT_AUTHOR_PROFILE_ID } from "../src/operatorAgent/profiles/agentAuthor.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WORKSHOP_AUTHOR_PROFILE_ID } from "../src/operatorAgent/profiles/workshopAuthor.js";
import {
  AGENT_PORT_BACKENDS,
  createPiAgentPort,
  resolveAgentPort,
} from "../src/operatorAgent/agentPort.js";

describe("resolveAgentPort", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "sf-agent-port-"));

  it("defaults to the Pi agent port and registers Workshop Author", () => {
    expect(AGENT_PORT_BACKENDS).toEqual(["pi"]);
    const port = resolveAgentPort({ owner: LOCAL_OWNER, cwd, projectRoot: cwd });
    expect(port.listProfiles().map((profile) => profile.id)).toEqual([
      WORKSHOP_AUTHOR_PROFILE_ID,
      AGENT_AUTHOR_PROFILE_ID,
      "stageflow-guide",
    ]);
    expect(
      createPiAgentPort({
  owner: LOCAL_OWNER, cwd, projectRoot: cwd }).listProfiles().map((profile) => profile.id),
    ).toEqual([WORKSHOP_AUTHOR_PROFILE_ID, AGENT_AUTHOR_PROFILE_ID, "stageflow-guide"]);
  });

  it("selects Pi when the backend is set", () => {
    const port = resolveAgentPort({
  owner: LOCAL_OWNER, cwd, projectRoot: cwd, backend: "pi" });
    expect(port.listProfiles().map((profile) => profile.id)).toEqual([
      WORKSHOP_AUTHOR_PROFILE_ID,
      AGENT_AUTHOR_PROFILE_ID,
      "stageflow-guide",
    ]);
  });
});
