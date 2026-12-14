/**
 * Turns OpenUI's own telemetry off before `@openuidev/lang-core` loads. Every
 * entry reaches lang-core (the CLI, the Host, `stageflow`, `stageflow/kernel`,
 * `stageflow/conformance`), so the opt-out lives where it is loaded, not in
 * each entry. `DO_NOT_TRACK` is left to the CLI and the Host.
 */
export function disableOpenUiTelemetry(env: NodeJS.ProcessEnv = process.env): void {
  env.OPENUI_TELEMETRY_DISABLED = "1";
  delete env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
}
