import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalJson } from "../evals/canonical.js";
import { normalizeCspOrigin, parseStoredHtmlManifest, type HtmlCsp } from "./htmlManifest.js";
import { isLiveHtmlKind } from "./kinds.js";
import { ArtifactPublishError } from "./limits.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ArtifactHeadRow, ArtifactStorePort, OriginApprovalRow } from "./storePort.js";

export const ORIGIN_APPROVAL_CAP = 8;

export const ORIGIN_APPROVAL_WARNING = "origins need approval in the console before they take effect";

export const ORIGIN_APPROVERS = ["console", "cli", "api"] as const;
export type OriginApprover = (typeof ORIGIN_APPROVERS)[number];

export type NormalizedOrigins = {
  connect: string[];
  resource: string[];
  base: string[];
};

export type ArtifactOriginView = NormalizedOrigins & {
  hash: string;
  approved: boolean;
  approved_at: string | null;
};

export type OriginApprovalRecord = OriginApprovalRow;

type ArtifactHead = ArtifactHeadRow;

function normalizeList(values: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const value of values ?? []) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    const parsed = normalizeCspOrigin(trimmed);
    out.add("origin" in parsed ? parsed.origin : trimmed.toLowerCase());
  }
  return [...out].sort();
}

export function normalizeOrigins(csp: HtmlCsp | null | undefined): NormalizedOrigins {
  return {
    connect: normalizeList(csp?.connectDomains),
    resource: normalizeList(csp?.resourceDomains),
    base: normalizeList(csp?.baseUriDomains),
  };
}

export function originsHash(csp: HtmlCsp | null | undefined): string {
  return createHash("sha256").update(canonicalJson(normalizeOrigins(csp))).digest("hex");
}

export function declaredOriginCount(csp: HtmlCsp | null | undefined): number {
  const lists = normalizeOrigins(csp);
  return lists.connect.length + lists.resource.length + lists.base.length;
}

function originView(csp: HtmlCsp | null | undefined, approvedAt: string | undefined): ArtifactOriginView {
  const lists = normalizeOrigins(csp);
  const hash = originsHash(csp);
  if (declaredOriginCount(csp) === 0) {
    return { ...lists, hash, approved: true, approved_at: null };
  }
  return { ...lists, hash, approved: approvedAt !== undefined, approved_at: approvedAt ?? null };
}

/** The same view, read through the store. */
export async function readOriginApprovalView(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  csp: HtmlCsp | null | undefined,
): Promise<ArtifactOriginView> {
  if (declaredOriginCount(csp) === 0) return originView(csp, undefined);
  const approval = await store.getOriginApproval(owner, storageKey, originsHash(csp));
  return originView(csp, approval?.approvedAt);
}

export function listOriginApprovals(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
): Promise<OriginApprovalRecord[]> {
  return store.listOriginApprovals(owner, storageKey);
}

export async function isApproved(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  hash: string,
): Promise<boolean> {
  return (await store.getOriginApproval(owner, storageKey, hash)) !== undefined;
}

function notFound(message = "Artifact not found"): never {
  throw new ArtifactPublishError(404, "artifact.not_found", message);
}

function invalidShape(message: string): never {
  throw new ArtifactPublishError(400, "artifact.invalid_shape", message, [{ path: "origins", message }]);
}

function mismatch(hash: string): never {
  throw new ArtifactPublishError(
    409,
    "artifact.origins_mismatch",
    "origins hash does not match the current manifest",
    [{ path: "origins_hash", message: "origins hash does not match the current manifest" }],
    undefined,
    { current_hash: hash },
  );
}

async function loadHead(store: ArtifactStorePort, owner: OwnerScope, storageKey: string): Promise<ArtifactHead> {
  const row = await store.getArtifactHead(owner, storageKey);
  if (row === undefined || row.hidden !== 0 || row.deleted_at !== null || storageKey.includes("::eval:")) {
    notFound();
  }
  return row!;
}

async function readVersionCsp(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  version: number,
): Promise<HtmlCsp | undefined> {
  const row = await store.getVersion(owner, storageKey, version);
  if (row === undefined) return undefined;
  return parseStoredHtmlManifest(row.manifest_json)?.csp ?? {};
}

export async function approveOrigins(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  input: { originsHash: string; version?: number; by: OriginApprover },
): Promise<{ origins: ArtifactOriginView; approved: true; approved_at: string }> {
  if (!ORIGIN_APPROVERS.includes(input.by)) invalidShape("approved_by is not valid");
  if (!/^[a-f0-9]{64}$/.test(input.originsHash)) invalidShape("origins_hash is not valid");
  const head = await loadHead(store, owner, storageKey);
  if (!isLiveHtmlKind(head.kind)) invalidShape("no origins to approve");
  const version = input.version ?? head.current_version;
  const csp = await readVersionCsp(store, owner, storageKey, version);
  if (csp === undefined) notFound("Artifact version not found");
  if (declaredOriginCount(csp) === 0) invalidShape("no origins to approve");
  const hash = originsHash(csp);
  if (hash !== input.originsHash) mismatch(hash);
  const approvedAt = new Date().toISOString();
  await store.approveOrigins(owner, {
    storageKey,
    hash,
    originsJson: canonicalJson(normalizeOrigins(csp)),
    approvedAt,
    by: input.by,
    cap: ORIGIN_APPROVAL_CAP,
  });
  return {
    origins: await readOriginApprovalView(store, owner, storageKey, csp),
    approved: true,
    approved_at: approvedAt,
  };
}

export async function revokeOrigins(
  store: ArtifactStorePort,
  owner: OwnerScope,
  storageKey: string,
  hash?: string,
): Promise<{ revoked: number; origins: ArtifactOriginView | null }> {
  const head = await loadHead(store, owner, storageKey);
  const revoked = await store.revokeOrigins(owner, storageKey, hash);
  const current = isLiveHtmlKind(head.kind) ? await readVersionCsp(store, owner, storageKey, head.current_version) : undefined;
  const origins = current === undefined ? null : await readOriginApprovalView(store, owner, storageKey, current);
  return { revoked, origins };
}

export function deleteOriginApprovals(db: Database.Database, keys: readonly string[]): void {
  const chunkSize = 80;
  for (let offset = 0; offset < keys.length; offset += chunkSize) {
    const slice = keys.slice(offset, offset + chunkSize);
    if (slice.length === 0) continue;
    const params: Record<string, string> = {};
    slice.forEach((key, index) => {
      params[`k${index}`] = key;
    });
    const names = slice.map((_, index) => `@k${index}`).join(", ");
    db.prepare(`DELETE FROM artifact_origin_approvals WHERE artifact_key IN (${names})`).run(params);
  }
}
