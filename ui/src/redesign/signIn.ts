import type { HostInfo } from "../hostInfo";

const REMEMBERED_KEY = "stageflow.signInLink";

type SignInInfo = Pick<HostInfo, "managed" | "profile">;

/** Only an absolute `https` address with no user name or password, so never a script or a relative one. */
function checked(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? url.href : null;
  } catch {
    return null;
  }
}

/** Where people sign in, on a Host where they do it elsewhere: a managed Host that names the address. */
export function signInLink(info: SignInInfo): string | null {
  return info.managed ? checked(info.profile?.links?.signIn) : null;
}

/** Kept for this tab, because after a session ends a reload cannot read `/api/host-info` either. */
export function rememberSignIn(info: SignInInfo): void {
  try {
    const link = signInLink(info);
    if (link === null) sessionStorage.removeItem(REMEMBERED_KEY);
    else sessionStorage.setItem(REMEMBERED_KEY, link);
  } catch {
    // no storage
  }
}

export function rememberedSignIn(): string | null {
  try {
    return checked(sessionStorage.getItem(REMEMBERED_KEY));
  } catch {
    return null;
  }
}

/** The sign-in address, asking to come back to `page`. The return address always starts with the console's origin. */
export function signInAddress(link: string, page: Pick<Location, "origin" | "pathname" | "search" | "hash">): string {
  const address = new URL(link);
  address.searchParams.set("return_to", `${page.origin}${page.pathname}${page.search}${page.hash}`);
  return address.href;
}
