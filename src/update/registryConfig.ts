import { UPDATE_NPM_REGISTRY_ENV } from "./constants.js";

const PUBLIC_NPM = "https://registry.npmjs.org";

export function resolveNpmRegistryUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[UPDATE_NPM_REGISTRY_ENV]?.trim();
  if (override) return trimTrailingSlash(override);
  const fromEnv =
    env.npm_config_registry?.trim() ||
    env.NPM_CONFIG_REGISTRY?.trim();
  if (fromEnv) return trimTrailingSlash(fromEnv);
  return PUBLIC_NPM;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}