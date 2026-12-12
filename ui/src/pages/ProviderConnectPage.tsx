import { capabilityAvailable, useHostInfo } from "../hostInfo";
import { FirstRunConnect } from "../redesign/connect/FirstRunConnect";
import { ProviderSetupByHost } from "../redesign/settings/ProviderSetupByHost";

export function ProviderConnectPage(props: Parameters<typeof FirstRunConnect>[0]) {
  const hostInfo = useHostInfo();
  if (!capabilityAvailable(hostInfo, "provider_setup")) {
    return (
      <div className="flex flex-1 items-center justify-center p-10">
        <ProviderSetupByHost />
      </div>
    );
  }
  return <FirstRunConnect {...props} />;
}
