import { describe } from "vitest";
import { LocalRunQueue } from "../src/runtime/localRunQueue.js";
import { defineRunQueueConformance } from "../src/conformance/runQueueConformance.js";

describe("LocalRunQueue", () => {
  defineRunQueueConformance("LocalRunQueue", (now) => new LocalRunQueue(now));
});
