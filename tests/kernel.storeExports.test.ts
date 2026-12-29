import { expect, it } from "vitest";
import {
  BUCKET_TAG_PREFIX,
  compareChannelNames,
  EVAL_LIMITS,
  EvalStoreError,
  revisionStorageFailed,
} from "../src/kernel/index.js";
import * as revisionStore from "../src/catalog/revisionStore.js";
import { EVAL_LIMITS as coreLimits } from "../src/evals/constants.js";
import { EvalStoreError as CoreEvalStoreError } from "../src/evals/storeError.js";
import { BUCKET_TAG_PREFIX as corePrefix } from "../src/evals/triage/constants.js";

// The types are checked against the packed package in hosted.pack.test.ts.
it("exports Core's own class, values and helpers to stores outside Core", () => {
  expect(EvalStoreError).toBe(CoreEvalStoreError);
  expect(EVAL_LIMITS).toBe(coreLimits);
  expect(BUCKET_TAG_PREFIX).toBe(corePrefix);
  expect(revisionStorageFailed).toBe(revisionStore.revisionStorageFailed);
  expect(compareChannelNames).toBe(revisionStore.compareChannelNames);
});
