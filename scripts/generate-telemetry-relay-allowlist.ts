import { writeFileSync } from "node:fs";
import { telemetryRelayAllowlist } from "../src/telemetry/registry.js";

writeFileSync(
  new URL("../infra/telemetry-relay/src/allowlist.json", import.meta.url),
  `${JSON.stringify(telemetryRelayAllowlist(), null, 2)}\n`,
);
