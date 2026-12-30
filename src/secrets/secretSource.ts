import type { OwnerScope } from "../owner/ownerScope.js";
import { defineErrorTag } from "../effect/errorTag.js";

/** Named groups of secrets. One group = one of today's files. */
export type SecretNamespace = "channels" | "mcp" | "identity" | "cursor";

export type SecretSourceErrorCode =
  | "SECRET_OWNER_UNSUPPORTED"
  | "SECRET_INVALID_INPUT"
  | "SECRET_STORAGE_FAILED"
  | "SECRET_RESOURCE_LIMIT";

/** The message is always the code, never a value or a path. */
export class SecretSourceError extends Error {
  declare readonly _tag: "SecretSourceError";
  readonly code: SecretSourceErrorCode;

  constructor(code: SecretSourceErrorCode) {
    super(code);
    this.name = "SecretSourceError";
    this.code = code;
  }
}

defineErrorTag(SecretSourceError, "SecretSourceError");

/** One write in a `setMany`; null deletes the name. */
export type SecretChange = { name: string; value: string | null };

export interface SecretSource {
  get(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<string | undefined>;
  has(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<boolean>;
  /** Names only, never values. */
  list(owner: OwnerScope, ns: SecretNamespace): Promise<string[]>;
  set(owner: OwnerScope, ns: SecretNamespace, name: string, value: string): Promise<void>;
  delete(owner: OwnerScope, ns: SecretNamespace, name: string): Promise<void>;
  /** Apply several writes in one namespace atomically: all or none. */
  setMany(owner: OwnerScope, ns: SecretNamespace, changes: SecretChange[]): Promise<void>;
}
