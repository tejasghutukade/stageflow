import path from "node:path";
import { globalStageflowHome } from "./globalHome.js";

export function resolveHostAgentDir(): string {
  const fromEnv = (process.env.PI_CODING_AGENT_DIR ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  return path.join(globalStageflowHome(), "agent");
}
