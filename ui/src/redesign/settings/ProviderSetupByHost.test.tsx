import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { setHostInfoForTests, type HostCapability } from "../../hostInfo";
import { ProviderConnectPage } from "../../pages/ProviderConnectPage";
import { PROVIDER_SETUP_BY_HOST_TEXT } from "./ProviderSetupByHost";

function hostWith(capabilities: HostCapability[]) {
  setHostInfoForTests({ hosted: true, managed: true, publicUrl: null, publicChatUrl: null, capabilities });
}

const off: HostCapability[] = [{ id: "provider_setup", available: false, reason: "disabled_by_host" }];
const on: HostCapability[] = [{ id: "provider_setup", available: true }];

afterEach(() => setHostInfoForTests(null));



describe("provider setup switched off by the Host", () => {
  it("replaces the connect page with one line", () => {
    hostWith(off);
    const html = renderToStaticMarkup(createElement(ProviderConnectPage, { onComplete: () => undefined }));
    expect(html).toContain(PROVIDER_SETUP_BY_HOST_TEXT);
    hostWith(on);
    expect(renderToStaticMarkup(createElement(ProviderConnectPage, { onComplete: () => undefined }))).not.toContain(PROVIDER_SETUP_BY_HOST_TEXT);
  });
});
