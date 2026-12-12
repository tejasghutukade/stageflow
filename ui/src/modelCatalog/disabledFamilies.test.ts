import { describe, expect, it } from "vitest";
import type { CatalogProvider } from "../api";
import { capabilityAvailable, type HostCapability } from "../hostInfo";
import { withoutDisabledFamilies } from "./modelCatalog";

const model = (id: string) => ({ id, provider: id.split("/")[0] ?? "", name: id, free: false, nativeTools: false });
const providers: CatalogProvider[] = [
  { id: "anthropic", name: "Anthropic", source: "live", models: [model("anthropic/claude-sonnet-4-5")] },
  { id: "cursor", name: "Cursor", source: "live", models: [model("cursor/composer-2")] },
  { id: "openrouter", name: "OpenRouter", source: "live", models: [model("openrouter/x"), model("cursor/y")] },
];

function filterWith(capabilities: HostCapability[]) {
  return withoutDisabledFamilies(providers, (id) => capabilityAvailable({ capabilities }, id));
}

describe("model picker: disabled families", () => {
  it("keeps every model when the Host offers Cursor or has not answered", () => {
    expect(filterWith([])).toEqual(providers);
    expect(filterWith([{ id: "model_provider:cursor", available: true }])).toEqual(providers);
  });

  it("drops cursor models when model_provider:cursor is off", () => {
    const result = filterWith([{ id: "model_provider:cursor", available: false, reason: "disabled_by_host" }]);
    expect(result.map((p) => p.id)).toEqual(["anthropic", "openrouter"]);
    expect(result.flatMap((p) => p.models.map((m) => m.id))).toEqual(["anthropic/claude-sonnet-4-5", "openrouter/x"]);
  });
});
