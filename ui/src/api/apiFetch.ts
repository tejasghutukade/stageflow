import { notifyControlTokenRequired } from "./controlToken";

/** A `401` that is about a repository's git credentials, not about who is asking. */
async function aboutRepository(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { code?: unknown } | null;
    return body?.code === "repository_auth_failed";
  } catch {
    return false;
  }
}

/** `fetch` for the Host's API: a request it refuses as unauthenticated asks the person to sign in. */
export async function apiFetch(...args: Parameters<typeof fetch>): Promise<Response> {
  const res = await fetch(...args);
  if (res.status === 401 && !(await aboutRepository(res))) notifyControlTokenRequired();
  return res;
}
