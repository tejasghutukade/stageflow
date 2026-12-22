import { defineErrorTag } from "../effect/errorTag.js";

export const MEMORY_ERROR_CODES = [
  "MEMORY_INVALID_ID",
  "MEMORY_INVALID_DESCRIPTION",
  "MEMORY_INVALID_KEY",
  "MEMORY_EXISTS",
  "MEMORY_NOT_FOUND",
  "MEMORY_NO_PREVIOUS",
  "MEMORY_CARD_EXISTS",
  "MEMORY_CARD_NOT_FOUND",
  "MEMORY_TOO_MANY_CARDS",
  "MEMORY_MISMATCH",
  "MEMORY_UNREADABLE",
  "MEMORY_TOO_LARGE",
  "MEMORY_NOT_ATTACHED",
] as const;

export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[number];

export class MemoryError extends Error {
  declare readonly _tag: "MemoryError";
  readonly code: MemoryErrorCode;

  constructor(code: MemoryErrorCode) {
    super(code);
    this.name = "MemoryError";
    this.code = code;
  }
}

defineErrorTag(MemoryError, "MemoryError");

export type MemoryMeta = { id: string; description: string };

export type MemoryListItem = MemoryMeta & { cardCount: number };

export type MemoryRecord = MemoryMeta & { body: string };

export type MemoryCardHit = { key: string; snippet: string };
