import type { AuthPrompt } from "@earendil-works/pi-ai";

/**
 * Pi 1.0 made Anthropic sign-in ask "browser or copy code" first. Stageflow keeps the browser sign-in, which also
 * takes a pasted code, without asking. Undefined for every other prompt.
 */
export function presetLoginMethod(prompt: AuthPrompt): string | undefined {
  if (prompt.type !== "select") return undefined;
  const ids = prompt.options.map((option) => option.id);
  return ids.includes("browser") && ids.includes("copy_code") ? "browser" : undefined;
}
