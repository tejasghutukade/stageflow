import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostInfo } from "../hostInfo";
import { rememberSignIn, rememberedSignIn, signInAddress, signInLink } from "./signIn";

const managed = (signIn?: string): Pick<HostInfo, "managed" | "profile"> => ({
  managed: true,
  profile: signIn === undefined ? {} : { links: { signIn } },
});

function stubSessionStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  return store;
}

afterEach(() => vi.unstubAllGlobals());

describe("signInLink", () => {
  it("is the profile's sign-in link on a managed Host only", () => {
    expect(signInLink(managed("https://example.com/sign-in"))).toBe("https://example.com/sign-in");
    expect(signInLink({ managed: false, profile: { links: { signIn: "https://example.com/sign-in" } } })).toBeNull();
    expect(signInLink(managed())).toBeNull();
    expect(signInLink({ managed: true })).toBeNull();
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "http://example.com/sign-in",
    "https://user:pass@example.com/sign-in",
    "/sign-in",
    "//example.com/sign-in",
  ])("refuses %s", (link) => {
    expect(signInLink(managed(link))).toBeNull();
  });
});

describe("signInAddress", () => {
  it("asks to come back to the same page on the console's own origin", () => {
    const address = new URL(
      signInAddress("https://example.com/sign-in?team=a&return_to=https://elsewhere.test/#form", {
        origin: "https://console.example.com",
        pathname: "/",
        search: "?project=x",
        hash: "#/workshop?pipeline=a&b=1",
      }),
    );
    expect(address.origin + address.pathname).toBe("https://example.com/sign-in");
    expect(address.searchParams.get("team")).toBe("a");
    expect(address.searchParams.getAll("return_to")).toEqual(["https://console.example.com/?project=x#/workshop?pipeline=a&b=1"]);
    expect(address.hash).toBe("#form");
  });

  it("keeps a path that looks like another host on the console's origin", () => {
    const address = new URL(
      signInAddress("https://example.com/sign-in", {
        origin: "https://console.example.com",
        pathname: "//elsewhere.test/x",
        search: "",
        hash: "",
      }),
    );
    expect(new URL(address.searchParams.get("return_to")!).origin).toBe("https://console.example.com");
  });
});

describe("the remembered sign-in link", () => {
  it("is kept for this tab, and dropped when the Host stops naming one", () => {
    stubSessionStorage();
    rememberSignIn(managed("https://example.com/sign-in"));
    expect(rememberedSignIn()).toBe("https://example.com/sign-in");
    rememberSignIn({ managed: false });
    expect(rememberedSignIn()).toBeNull();
  });

  it("is checked again when read back", () => {
    stubSessionStorage().set("stageflow.signInLink", "javascript:alert(1)");
    expect(rememberedSignIn()).toBeNull();
  });

  it("is nothing when the browser has no storage", () => {
    vi.stubGlobal("sessionStorage", undefined);
    expect(() => rememberSignIn(managed("https://example.com/sign-in"))).not.toThrow();
    expect(rememberedSignIn()).toBeNull();
  });
});
