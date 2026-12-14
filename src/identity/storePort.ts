import type { SessionAssurance } from "./assurance.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type {
  ChannelConnectionRecord,
  ConsumerAssignmentView,
  ConsumerAuditView,
  ConsumerConnectionView,
  HandoffConnection,
  OidcConnection,
  SessionProtection,
} from "./storeModel.js";
import type { ChannelAssurance, ConsumerAuthority, ConsumerPermission } from "./types.js";

/**
 * Consumer identity rows. Every method is async and takes the owner first, then the workspace.
 * A multi-step write that must succeed or fail together is its own method. There is no
 * `transaction(fn)` and no database handle.
 *
 * One database file still belongs to one workspace. A call whose workspace does not match the
 * file throws. Rows are filtered by `owner_scope`, so two owners in that workspace do not see
 * each other.
 */
export interface IdentityStorePort {
  registerHandoff(owner: OwnerScope, workspaceId: string, connection: HandoffConnection): Promise<void>;
  connection(owner: OwnerScope, workspaceId: string, id: string): Promise<HandoffConnection>;
  registerOidc(owner: OwnerScope, workspaceId: string, input: Omit<OidcConnection, "status" | "subjectClaim"> & { freshnessMs?: number }, clientSecret: string, allowLoopback?: boolean): Promise<void>;
  oidcConnection(owner: OwnerScope, workspaceId: string, id: string): Promise<OidcConnection>;
  oidcSetup(owner: OwnerScope, workspaceId: string, id: string): Promise<OidcConnection>;
  oidcClientSecret(owner: OwnerScope, workspaceId: string, id: string): Promise<string>;
  markOidcValidated(owner: OwnerScope, workspaceId: string, id: string): Promise<void>;
  activateOidc(owner: OwnerScope, workspaceId: string, id: string): Promise<void>;
  beginOidc(owner: OwnerScope, workspaceId: string, state: string, connectionId: string, agentId: string, verifier: string, nonce: string, redirect: string, expiresAt: number): Promise<void>;
  consumeOidc(owner: OwnerScope, workspaceId: string, state: string): Promise<{ connectionId: string; agentId: string; verifier: string; nonce: string; redirect: string }>;
  assign(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string, accountId: string, mappingSource: string, permission: ConsumerPermission, expectedRevision?: number): Promise<string>;
  admit(owner: OwnerScope, workspaceId: string, connection: HandoffConnection, subject: string, assertionId: string, expiresAt: number): Promise<string>;
  establishSession(owner: OwnerScope, workspaceId: string, connectionId: string, agentId: string, subject: string, assertionId: string, expiresAt: number, assurance?: ChannelAssurance): Promise<string>;
  authenticate(owner: OwnerScope, workspaceId: string, token: string, agentId: string): Promise<ConsumerAuthority>;
  resolve(owner: OwnerScope, workspaceId: string, sessionId: string, agentId: string): Promise<ConsumerAuthority>;
  bind(owner: OwnerScope, workspaceId: string, conversation: string, sessionId: string, agentId: string, revision: number): Promise<void>;
  conversation(owner: OwnerScope, workspaceId: string, conversation: string, sessionId: string, agentId: string, revision?: number): Promise<ConsumerAuthority>;
  revoke(owner: OwnerScope, workspaceId: string, kind: "session" | "principal" | "connection" | "grant", id: string): Promise<void>;
  onChange(owner: OwnerScope, workspaceId: string, listener: () => void): Promise<() => void>;
  recordDisclosure(owner: OwnerScope, workspaceId: string, sessionId: string, resource: string, version: string): Promise<void>;
  disclosures(owner: OwnerScope, workspaceId: string, sessionId: string): Promise<Array<{ resource: string; version: string }>>;
  audit(owner: OwnerScope, workspaceId: string, principal: string | null, conversation: string | null, outcome: "allow" | "deny", reason: string): Promise<void>;
  currentTime(owner: OwnerScope, workspaceId: string): Promise<number>;
  listConnections(owner: OwnerScope, workspaceId: string): Promise<ConsumerConnectionView[]>;
  listAssignments(owner: OwnerScope, workspaceId: string): Promise<ConsumerAssignmentView[]>;
  listAudit(owner: OwnerScope, workspaceId: string, limit: number): Promise<ConsumerAuditView[]>;
  disableConnection(owner: OwnerScope, workspaceId: string, id: string): Promise<void>;
  rotateOidcSecret(owner: OwnerScope, workspaceId: string, id: string, clientSecret: string): Promise<void>;
  markOidcTested(owner: OwnerScope, workspaceId: string, id: string): Promise<void>;
  oidcTested(owner: OwnerScope, workspaceId: string, id: string): Promise<boolean>;
  setFreshnessMs(owner: OwnerScope, workspaceId: string, id: string, freshnessMs: number): Promise<void>;
  setRevocationSource(owner: OwnerScope, workspaceId: string, connectionId: string, url: string | null): Promise<void>;
  registerChannel(owner: OwnerScope, workspaceId: string, input: Omit<ChannelConnectionRecord, "active" | "assurance"> & { assurance?: ChannelAssurance }): Promise<void>;
  findChannelConnection(owner: OwnerScope, workspaceId: string, agentId: string, channelConnectionId: string, provider: string): Promise<ChannelConnectionRecord | undefined>;
  principalState(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string): Promise<{ id: string; accountId: string; mappingSource: string; active: boolean; revision: number } | undefined>;
  upsertLookupPrincipal(owner: OwnerScope, workspaceId: string, connectionId: string, subject: string, accountId: string): Promise<string>;
  latestChannelSession(owner: OwnerScope, workspaceId: string, principalId: string, agentId: string): Promise<{ sessionId: string; grantActive: boolean; expires: number } | undefined>;
  bindingFor(owner: OwnerScope, workspaceId: string, conversation: string): Promise<{ sessionId: string; agentId: string } | undefined>;
  openChannelSession(owner: OwnerScope, workspaceId: string, connectionId: string, agentId: string, subject: string, expiresAt: number, assurance: ChannelAssurance): Promise<{ sessionId: string; token: string }>;
  registerService(owner: OwnerScope, workspaceId: string, id: string, accountId: string, permission: ConsumerPermission): Promise<void>;
  openServiceAuthority(owner: OwnerScope, workspaceId: string, agentId: string): Promise<ConsumerAuthority>;
  narrowAuthority(owner: OwnerScope, workspaceId: string, parent: ConsumerAuthority, childAgentId: string, narrowing: { actions?: string[]; resources?: string[] | null; expiresAt?: number }): Promise<ConsumerAuthority>;
  touchEvidence(owner: OwnerScope, workspaceId: string, sessionId: string, at: number): Promise<void>;
  evidenceAt(owner: OwnerScope, workspaceId: string, sessionId: string): Promise<number | null>;
  saveRefreshSecret(owner: OwnerScope, workspaceId: string, sessionId: string, token: string | null): Promise<void>;
  refreshSecret(owner: OwnerScope, workspaceId: string, sessionId: string): Promise<string | null>;
  refreshMaterial(owner: OwnerScope, workspaceId: string, sessionId: string): Promise<{ holderId: string; secret: string } | null>;
  sessionAssurance(owner: OwnerScope, workspaceId: string, sessionId: string): Promise<SessionAssurance>;
  insertStepUp(owner: OwnerScope, workspaceId: string, input: { token: string; channelSessionId: string; agentId: string; accountId: string; principalId: string; expiresAt: number }): Promise<void>;
  peekStepUp(owner: OwnerScope, workspaceId: string, token: string): Promise<{ channelSessionId: string; agentId: string; accountId: string; principalId: string } | undefined>;
  consumeStepUp(owner: OwnerScope, workspaceId: string, token: string): Promise<{ channelSessionId: string; agentId: string; accountId: string; principalId: string } | undefined>;
  elevateChannelSession(owner: OwnerScope, workspaceId: string, sessionId: string, assurance: SessionAssurance, until: number): Promise<void>;
  sessionProtection(owner: OwnerScope, workspaceId: string, sessionId: string): Promise<SessionProtection>;
  /** Releases the database. Not scoped to one owner: the file is shared by the owners in it. */
  close(): Promise<void>;
}

/** A store plus the owner and workspace every call on it uses. */
export type IdentityAccess = {
  readonly port: IdentityStorePort;
  readonly owner: OwnerScope;
  readonly workspaceId: string;
};
