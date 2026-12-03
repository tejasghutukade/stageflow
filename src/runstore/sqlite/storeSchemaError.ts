import { defineErrorTag } from "../../effect/errorTag.js";
export type StoreSchemaErrorCode =
  | "store_schema_migration_required"
  | "store_schema_too_new";

export class StoreSchemaError extends Error {
  declare readonly _tag: "StoreSchemaError";
  readonly code: StoreSchemaErrorCode;

  constructor(message: string, code: StoreSchemaErrorCode) {
    super(message);
    this.name = "StoreSchemaError";
    this.code = code;
  }
}

defineErrorTag(StoreSchemaError, "StoreSchemaError");
