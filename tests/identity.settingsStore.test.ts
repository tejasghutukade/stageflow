import { defineIdentitySettingsStoreConformance } from "../src/conformance/identitySettingsStoreConformance.js";
import { MemoryIdentitySettingsStore } from "../src/identity/runtime.js";

defineIdentitySettingsStoreConformance("memory", () => new MemoryIdentitySettingsStore());
