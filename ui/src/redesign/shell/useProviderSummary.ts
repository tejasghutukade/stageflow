import { useCallback, useEffect, useRef, useState } from "react";
import { fetchProviderAuth, fetchProviders } from "../../api";
import { capabilityKnown, useHostInfo } from "../../hostInfo";
import { providerRowLabel } from "./providerRowLabel";

export type ProviderSummaryState = {
  label: string;
  ready: boolean;
  loading: boolean;
  connectedCount: number;
  failed: boolean;
};

const CACHE_MS = 30_000;
const PROVIDERS_CHANGED = "sf-providers-changed";

export const PROVIDERS_SET_UP_BY_HOST_LABEL = "Set up by the Host";

let cached: { at: number; providerSetup: boolean | null; value: ProviderSummaryState } | null = null;

/** Drop the rail cache and tell mounted shells to reload provider status. */
export function notifyProvidersChanged(): void {
  cached = null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PROVIDERS_CHANGED));
  }
}

export function useProviderSummary(): ProviderSummaryState {
  const providerSetup = capabilityKnown(useHostInfo(), "provider_setup");
  const latestSetup = useRef(providerSetup);
  latestSetup.current = providerSetup;
  const [state, setState] = useState<ProviderSummaryState>(() =>
    cached?.value ?? {
      label: "—",
      ready: false,
      loading: true,
      connectedCount: 0,
      failed: false,
    },
  );

  const load = useCallback(async (force = false) => {
    // A load started before host-info arrived must not overwrite the one that followed it.
    const commit = (value: ProviderSummaryState) => {
      if (latestSetup.current === providerSetup) setState(value);
    };
    // Until the Host says whether it offers provider setup, ask none of the routes it may refuse.
    if (providerSetup === null) return;
    const now = Date.now();
    if (!force && cached && cached.providerSetup === providerSetup && now - cached.at < CACHE_MS) {
      commit(cached.value);
      return;
    }
    setState((prev) => ({ ...prev, loading: true }));
    try {
      const { providers } = await fetchProviders();
      if (providers.length === 0) {
        const value = {
          label: "No providers",
          ready: false,
          loading: false,
          connectedCount: 0,
          failed: false,
        };
        cached = { at: now, providerSetup, value };
        commit(value);
        return;
      }
      if (!providerSetup) {
        // The Host supplies its providers and refuses the per-provider auth routes.
        const value = {
          label: PROVIDERS_SET_UP_BY_HOST_LABEL,
          ready: true,
          loading: false,
          connectedCount: providers.length,
          failed: false,
        };
        cached = { at: now, providerSetup, value };
        commit(value);
        return;
      }
      const statuses = await Promise.all(
        providers.map(async (p) => {
          try {
            const { provider } = await fetchProviderAuth(p.id);
            return provider.configured === true;
          } catch {
            return false;
          }
        }),
      );
      const configuredIds = providers
        .filter((_, i) => statuses[i])
        .map((p) => p.id);
      const ready =
        configuredIds.length > 0 && configuredIds.length === providers.length;
      const label =
        configuredIds.length === 0
          ? "No providers"
          : providerRowLabel(configuredIds);
      const value = {
        label,
        ready,
        loading: false,
        connectedCount: configuredIds.length,
        failed: false,
      };
      cached = { at: now, providerSetup, value };
      commit(value);
    } catch {
      commit({
        label: "Providers unavailable",
        ready: false,
        loading: false,
        connectedCount: 0,
        failed: true,
      });
    }
  }, [providerSetup]);

  useEffect(() => {
    void load();
    const onChange = () => {
      void load(true);
    };
    window.addEventListener(PROVIDERS_CHANGED, onChange);
    return () => window.removeEventListener(PROVIDERS_CHANGED, onChange);
  }, [load]);

  return state;
}
