import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { createRunStoreWithConnection } from "../src/runstore/createStore.js";
import { SqliteAgentStore } from "../src/runstore/sqlite/agentStore.js";
import { defineAgentStoreConformance } from "../src/conformance/agentStoreConformance.js";

const closers: Array<{ close(): void }> = [];

afterEach(() => {
  for (const db of closers.splice(0)) db.close();
});

describe("agent store", () => {
  defineAgentStoreConformance("memory", () => new MemoryAgentStore());

  defineAgentStoreConformance("sqlite", () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-agent-store-"));
    const { connection } = createRunStoreWithConnection({ rootDir: home, openerMode: "migrate" });
    closers.push(connection);
    return new SqliteAgentStore(connection);
  });
});
