import { defineMcpGrantStoreConformance } from "../src/conformance/index.js";
import { MemoryMcpGrantStore } from "../src/kernel/index.js";
import { ownerScope } from "../src/owner/ownerScope.js";

defineMcpGrantStoreConformance("MemoryMcpGrantStore", () => ({
  store: new MemoryMcpGrantStore(),
  owner: ownerScope("alice"),
  otherOwner: ownerScope("bob"),
}));
