import {
  ApiError,
  fetchProviderAuth,
  fetchProviders,
  fetchProvidersDetect,
  type CredentialSource,
} from "../api";
import { capabilityAvailable, loadHostInfo } from "../hostInfo";
import { countConfigured, needsFirstRun } from "./helpers";

export type ProviderAuthReadiness = {
  ready: boolean;
  credentialSource?: CredentialSource;
  message?: string;
  /** The Host supplies its models and does not offer provider setup, so nothing is checked here. */
  setByHost?: true;
};

export async function loadProviderAuthReadiness(): Promise<ProviderAuthReadiness> {
  if (!capabilityAvailable(await loadHostInfo(), "provider_setup")) {
    return { ready: true, setByHost: true };
  }
  let detect: Awaited<ReturnType<typeof fetchProvidersDetect>>;
  try {
    detect = await fetchProvidersDetect();
  } catch (err) {
    // Host info did not arrive, but the Host itself says it does not offer provider setup.
    if (err instanceof ApiError && err.status === 403 && err.code === "capability_disabled") {
      return { ready: true, setByHost: true };
    }
    throw err;
  }
  const listed = await fetchProviders();
  const statuses = await Promise.all(
    listed.providers.map(async (provider) => {
      try {
        const { provider: status } = await fetchProviderAuth(provider.id);
        return status;
      } catch {
        return undefined;
      }
    }),
  );
  const configuredCount = countConfigured(statuses);
  const credentialSource = detect.credentialSource;

  if (needsFirstRun(detect, configuredCount)) {
    if (credentialSource === undefined) {
      return {
        ready: false,
        message:
          "Connect providers before starting a run. Add API keys or OAuth in Stageflow, or set up Cursor (SDK) with CURSOR_API_KEY.",
      };
    }
    return {
      ready: false,
      credentialSource,
      message:
        "Connect at least one model provider in Settings → Providers (Pi API key or OAuth, or Cursor SDK with CURSOR_API_KEY) before starting a run.",
    };
  }

  return { ready: true, credentialSource };
}
