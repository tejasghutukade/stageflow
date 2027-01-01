// Public entry `stageflow/conformance`: the suites Core runs against its own
// kernel implementations. Each `define*Conformance` registers vitest tests, so
// call it at the top level of a test file. Needs the optional peer `vitest`.

export { defineA2aStoreConformance, type A2aStoreFixture } from "./a2aStoreConformance.js";
export { defineAgentStoreConformance } from "./agentStoreConformance.js";
export {
  defineArtifactStoreConformance,
  artifactRow,
  versionRow,
  type ArtifactSeed,
  type ArtifactStoreHarness,
} from "./artifactStoreConformance.js";
export { defineAuthorSessionStoreConformance, type AuthorSessionStoreFixture } from "./authorSessionStoreConformance.js";
export { defineDraftStoreConformance, type DraftStoreFixture } from "./draftStoreConformance.js";
export { defineBlobStoreConformance } from "./blobStoreConformance.js";
export {
  defineCatalogDefinitionStoreConformance,
  type CatalogDefinitionStoreFixture,
} from "./catalogDefinitionStoreConformance.js";
export { defineEmailTriggerStoreConformance } from "./emailTriggerStoreConformance.js";
export { defineEvalStoreConformance, type EvalStoreFixture } from "./evalStoreConformance.js";
export { defineFunctionStoreConformance, type FunctionStoreFixture } from "./functionStoreConformance.js";
export { defineHostConfigStoreConformance, type HostConfigStoreFixture } from "./hostConfigStoreConformance.js";
export { defineIdentityStoreConformance } from "./identityStoreConformance.js";
export { defineIdentitySettingsStoreConformance } from "./identitySettingsStoreConformance.js";
export { defineInboundEventStoreConformance } from "./inboundEventStoreConformance.js";
export { defineMailboxStoreConformance, type MailboxStoreFixture } from "./mailboxStoreConformance.js";
export { defineMcpGrantStoreConformance, type McpGrantStoreFixture } from "./mcpGrantStoreConformance.js";
export { defineMemoryStoreConformance, type MemoryStoreFixture } from "./memoryStoreConformance.js";
export { defineRevisionStoreConformance, type RevisionStoreFixture } from "./revisionStoreConformance.js";
export { defineRunEventStoreConformance, type RunEventStoreFixture } from "./runEventStoreConformance.js";
export { defineRunQueueConformance } from "./runQueueConformance.js";
export { defineRunStoreConformance, type RunStoreFixture } from "./runStoreConformance.js";
export { defineSecretSourceConformance, type SecretSourceFixture } from "./secretSourceConformance.js";
export { defineSendLedgerStoreConformance, type SendLedgerStoreFixture } from "./sendLedgerStoreConformance.js";
export { defineTimerStoreConformance } from "./timerStoreConformance.js";
export {
  defineWorkspaceSnapshotsConformance,
  type WorkspaceSnapshotsConformanceOptions,
} from "./workspaceSnapshotsConformance.js";
