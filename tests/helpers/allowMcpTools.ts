import { changeMcpToolPins } from "../../src/config/mcpHostCatalog.js";

/** Forgets that a console server is new, so its tools are Allow as those of a server configured before pinning are. */
export async function allowMcpTools(...names: string[]): Promise<void> {
  for (const name of names) await changeMcpToolPins(name, () => ({}));
}
