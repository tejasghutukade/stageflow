export type ListedModel = { id: string; supported_parameters?: string[]; expiration_date?: string | null };

export type KeyInfo = {
  usage: number;
  limit_remaining: number | null;
  free_model_daily_requests?: { used: number; limit: number; remaining: number };
};

const BASE = "https://openrouter.ai/api/v1";

async function getJson<T>(path: string, key?: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`OpenRouter GET ${path} returned ${res.status}`);
  return (await res.json()) as T;
}

export async function getKeyInfo(key: string): Promise<KeyInfo> {
  return (await getJson<{ data: KeyInfo }>("/key", key)).data;
}

export async function listModels(): Promise<ListedModel[]> {
  return (await getJson<{ data: ListedModel[] }>("/models")).data;
}

/** Stages run model-written shell commands next to the key, so only a capped key is accepted. */
export function assertKeyUsable(info: KeyInfo): void {
  if (info.limit_remaining === null || info.limit_remaining === undefined) {
    throw new Error(
      "This OpenRouter key has no credit limit. Create a dedicated key with a low limit at https://openrouter.ai/settings/keys.",
    );
  }
  if (info.limit_remaining <= 0) throw new Error("This OpenRouter key has no credit left under its limit.");
}
