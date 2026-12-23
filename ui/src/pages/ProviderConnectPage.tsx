import { capabilityKnown, useHostInfo } from "../hostInfo";
import { FirstRunConnect } from "../redesign/connect/FirstRunConnect";
import { ProviderSetupByHost } from "../redesign/settings/ProviderSetupByHost";

export function ProviderConnectPage(props: Parameters<typeof FirstRunConnect>[0]) {
  const providerSetup = capabilityKnown(useHostInfo(), "provider_setup");
  if (providerSetup === null) return null;
  if (!providerSetup) {
    return (
      <div className="flex flex-1 items-center justify-center p-10">
        <ProviderSetupByHost />
      </div>
    );
  }
  return <FirstRunConnect {...props} />;
}
