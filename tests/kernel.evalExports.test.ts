import { expect, it } from "vitest";
import {
  BUCKET_TAG_PREFIX,
  EVAL_LIMITS,
  EvalStoreError,
  type EvalStorePort,
  type SuggestionInput,
  type SuggestionRow,
} from "../src/kernel/index.js";
import { EVAL_LIMITS as coreLimits } from "../src/evals/constants.js";
import { EvalStoreError as CoreEvalStoreError } from "../src/evals/storeError.js";
import { BUCKET_TAG_PREFIX as corePrefix } from "../src/evals/triage/constants.js";

type Upsert = EvalStorePort["upsertEvalSuggestions"];

it("exports what an eval store outside Core needs, as Core's own class and values", () => {
  expect(EvalStoreError).toBe(CoreEvalStoreError);
  expect(EVAL_LIMITS).toBe(coreLimits);
  expect(BUCKET_TAG_PREFIX).toBe(corePrefix);
  const inputs: SuggestionInput[] = [] satisfies Parameters<Upsert>[2];
  const rows: SuggestionRow[] = [] satisfies Awaited<ReturnType<Upsert>>;
  expect([inputs, rows]).toEqual([[], []]);
});
