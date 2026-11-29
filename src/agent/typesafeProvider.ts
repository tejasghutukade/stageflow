import { resolveTypesafeKey } from "../evals/triage/credentials.js";
import { TYPESAFE_PROVIDER_ID } from "../evals/triage/constants.js";
import {
  removeProviderApiKey,
  writeProviderApiKey,
} from "../evals/providerKeys.js";
import { resolveCredentialBinding } from "../runtime/credentialBinding.js";
import type { ProviderAuthStatus, ProviderSummary } from "./providerAuth.js";

export function isTypesafeProviderId(providerId: string): boolean {
  return providerId === TYPESAFE_PROVIDER_ID;
}

export function typesafeProviderSummary(): ProviderSummary {
  return {
    id: TYPESAFE_PROVIDER_ID,
    name: "TypeSafe",
    supportsApiKey: true,
    supportsOauth: false,
  };
}

export function withTypesafeProvider(
  providers: ProviderSummary[],
): ProviderSummary[] {
  const summary = typesafeProviderSummary();
  const without = providers.filter((provider) => provider.id !== summary.id);
  return [...without, summary].sort((a, b) => a.id.localeCompare(b.id));
}

export function typesafeAuthStatus(cwd: string): ProviderAuthStatus {
  const lookup = resolveTypesafeKey(cwd);
  const configured = lookup.key !== undefined;
  const source = configured ? lookup.sources[0] : undefined;
  return {
    providerId: TYPESAFE_PROVIDER_ID,
    configured,
    authKind: configured ? "api_key" : "none",
    ...(source !== undefined ? { source } : {}),
  };
}

export function storeTypesafeApiKeyAtPath(authPath: string, apiKey: string): void {
  writeProviderApiKey(authPath, TYPESAFE_PROVIDER_ID, apiKey);
}

export function clearTypesafeApiKeyAtPath(authPath: string): void {
  removeProviderApiKey(authPath, TYPESAFE_PROVIDER_ID);
}

export function storeTypesafeApiKey(cwd: string, apiKey: string): void {
  storeTypesafeApiKeyAtPath(resolveCredentialBinding(cwd).authPath, apiKey);
}

export function clearTypesafeApiKey(cwd: string): void {
  clearTypesafeApiKeyAtPath(resolveCredentialBinding(cwd).authPath);
}