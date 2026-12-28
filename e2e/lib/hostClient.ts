import { ProviderError } from "./verdict.js";

export type Response<T> = { status: number; body: T };

export class HostClient {
  constructor(
    private readonly baseUrl: () => string,
    private readonly token: string,
  ) {}

  get url(): string {
    return this.baseUrl();
  }

  async raw<T = any>(
    method: string,
    path: string,
    body?: unknown,
    options: { headers?: Record<string, string>; anonymous?: boolean; rawBody?: string; timeoutMs?: number } = {},
  ): Promise<Response<T>> {
    const url = this.baseUrl();
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...(options.anonymous ? {} : { authorization: `Bearer ${this.token}` }),
        ...(method === "GET" ? {} : { "content-type": "application/json", origin: url }),
        ...options.headers,
      },
      ...(options.rawBody !== undefined
        ? { body: options.rawBody }
        : body !== undefined
          ? { body: JSON.stringify(body) }
          : {}),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // not JSON
    }
    return { status: res.status, body: parsed as T };
  }

  private async expect<T>(method: string, path: string, body?: unknown, allow: number[] = []): Promise<T> {
    const res = await this.raw<T>(method, path, body);
    if (res.status >= 300 && !allow.includes(res.status)) {
      const message = `${method} ${path} returned ${res.status}: ${JSON.stringify(res.body).slice(0, 1500)}`;
      // Some calls run a model turn before they answer, and report its failure as their own.
      const providerFailed = String((res.body as { error?: unknown })?.error ?? "").startsWith("provider error:");
      throw providerFailed ? new ProviderError(message) : new Error(message);
    }
    return res.body;
  }

  get<T = any>(path: string): Promise<T> {
    return this.expect<T>("GET", path);
  }

  post<T = any>(path: string, body?: unknown, allow: number[] = []): Promise<T> {
    return this.expect<T>("POST", path, body ?? {}, allow);
  }

  patch<T = any>(path: string, body: unknown): Promise<T> {
    return this.expect<T>("PATCH", path, body);
  }
}
