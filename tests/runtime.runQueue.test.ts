import { describe } from "vitest";
import { LocalRunQueue } from "../src/runtime/localRunQueue.js";
import { runQueueConformance } from "./helpers/runQueueConformance.js";

describe("LocalRunQueue", () => {
  runQueueConformance("LocalRunQueue", (now) => new LocalRunQueue(now));
});
