import { getRequestOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";

const LINK_NAMES = ["help", "signIn", "signOut", "people", "usage", "apiKeys"] as const;

/** What an embedding Host tells the console about one owner's workspace. Every address is an absolute `https` URL. */
export type HostProfile = {
  workspaceName?: string;
  /** The address an owner's user gives their MCP client. */
  mcpUrl?: string;
  links?: Partial<Record<(typeof LINK_NAMES)[number], string>>;
};

export type HostProfileResolver = (owner: OwnerScope) => HostProfile | undefined | Promise<HostProfile | undefined>;

/** `value` as an absolute `https` URL with no user name or password, or undefined. Nothing is added to a partial one. */
function httpsLink(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https:\/\/[^/?#\\]/i.test(value) || /[\s\u0000-\u001f]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.username === "" && url.password === "" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function checked(field: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const link = httpsLink(value);
  if (link === undefined) console.warn(`hostProfile: ${field} ignored: not an absolute https URL without credentials`);
  return link;
}

/** The request owner's profile, holding only the known fields that pass their check. Empty when the resolver fails. */
export async function resolveHostProfile(resolver: HostProfileResolver): Promise<HostProfile> {
  let given: HostProfile | undefined;
  try {
    given = await resolver(getRequestOwner());
  } catch (error) {
    console.warn(`hostProfile failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const profile: HostProfile = {};
  const name = typeof given?.workspaceName === "string" ? given.workspaceName.trim() : "";
  if (name !== "") profile.workspaceName = name;
  const mcpUrl = checked("mcpUrl", given?.mcpUrl);
  if (mcpUrl !== undefined) profile.mcpUrl = mcpUrl;
  const links: NonNullable<HostProfile["links"]> = {};
  for (const key of LINK_NAMES) {
    const link = checked(`links.${key}`, given?.links?.[key]);
    if (link !== undefined) links[key] = link;
  }
  if (Object.keys(links).length > 0) profile.links = links;
  return profile;
}
