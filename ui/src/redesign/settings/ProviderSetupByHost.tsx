export const PROVIDER_SETUP_BY_HOST_TEXT = "Model providers are set up by the Host.";

/** Stands in for the provider pages when the Host switches provider setup off. */
export function ProviderSetupByHost() {
  return (
    <div className="flex flex-col gap-1.5" data-testid="provider-setup-by-host">
      <h1 className="font-sans text-xl font-semibold tracking-[-0.4px] text-[var(--sf-text-1)]">
        Providers
      </h1>
      <p className="max-w-xl font-sans text-[13px] text-[var(--sf-text-2)]">
        {PROVIDER_SETUP_BY_HOST_TEXT}
      </p>
    </div>
  );
}
