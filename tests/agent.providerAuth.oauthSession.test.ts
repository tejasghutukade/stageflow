import { beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import type { AuthInteraction, Provider } from "@earendil-works/pi-ai";
import {
  makeMutationLock,
  ProviderAuthError,
  type ProviderAuthContext,
  type ProviderAuthRuntime,
} from "../src/agent/providerAuth.js";
import {
  createOAuthLoginSessionManager,
  DEVICE_CODE_UNAVAILABLE_MESSAGE,
  type OAuthLoginSessionManager,
} from "../src/agent/oauthSessionManager.js";
import { writeCredentialSourceToFile } from "../src/runtime/settingsFile.js";

function fakeProvider(partial: {
  id: string;
  name: string;
  supportsOauth?: boolean;
}): Provider {
  return {
    id: partial.id,
    name: partial.name,
    auth: {
      ...(partial.supportsOauth
        ? {
            oauth: {
              name: `${partial.name} OAuth`,
              async login() {
                return {
                  type: "oauth" as const,
                  refresh: "r",
                  access: "a",
                  expires: Date.now() + 60_000,
                };
              },
              async refresh(c) {
                return c;
              },
              async toAuth() {
                return { apiKey: "x" };
              },
            },
          }
        : {}),
    },
    getModels: () => [],
    stream: () => {
      throw new Error("not implemented");
    },
    streamSimple: () => {
      throw new Error("not implemented");
    },
  } as unknown as Provider;
}

function createFakeRuntime(options?: {
  onLogin?: (
    providerId: string,
    type: "api_key" | "oauth",
    interaction: AuthInteraction,
  ) => Promise<void>;
}): ProviderAuthRuntime {
  const providers = [
    fakeProvider({
      id: "oauth-provider",
      name: "OAuth Provider",
      supportsOauth: true,
    }),
    fakeProvider({ id: "key-only", name: "Key Only" }),
  ];
  const store = new Map<string, "api_key" | "oauth">();

  return {
    getProviders: () => providers,
    getProvider: (id) => providers.find((p) => p.id === id),
    getProviderAuthStatus: (id) => ({
      configured: store.has(id),
      source: store.has(id) ? "stored" : undefined,
    }),
    listCredentials: async () =>
      [...store.entries()].map(([providerId, type]) => ({ providerId, type })),
    checkAuth: async (id) => {
      const type = store.get(id);
      return type ? { type, source: "stored" } : undefined;
    },
    login: async (providerId, type, interaction) => {
      try {
        if (options?.onLogin) {
          await options.onLogin(providerId, type, interaction);
        }
        store.set(providerId, type);
        return { type, key: "redacted" };
      } catch (err) {
        if (err instanceof CredentialSynchronizationError) {
          store.set(providerId, type);
        }
        throw err;
      }
    },
    logout: async (providerId) => {
      store.delete(providerId);
    },
  };
}

async function waitFor(
  pred: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timeout waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeTestContext(runtime: ProviderAuthRuntime): ProviderAuthContext {
  return {
    createRuntime: async () => runtime,
    lock: makeMutationLock(),
  };
}

describe("providerAuth oauth sessions", () => {
  let sessions: OAuthLoginSessionManager;

  beforeEach(() => {
    sessions = createOAuthLoginSessionManager();
  });

  it("auth_url then manual_code completes without retaining the answer", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-manual-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const canary = "PASTE-URL-CANARY-secret-xyz";
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        interaction.notify({
          type: "auth_url",
          url: "https://example.test/oauth",
          instructions: "Open and sign in",
        });
        const code = await interaction.prompt({
          type: "manual_code",
          message: "Paste redirect URL",
          placeholder: "https://...",
        });
        if (code !== canary) throw new Error("wrong answer");
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    expect(started.status).toBe("running");

    await waitFor(() => {
      const s = sessions.get(started.id);
      return s?.pendingPrompt?.type === "manual_code";
    });
    const pending = sessions.get(started.id)!;
    expect(pending.events.some((e) => e.type === "auth_url")).toBe(true);

    const afterAnswer = sessions.answer(started.id, canary);
    expect(JSON.stringify(afterAnswer)).not.toContain(canary);
    expect(afterAnswer.pendingPrompt).toBeUndefined();

    await waitFor(() => sessions.get(started.id)?.status === "completed");
    const done = sessions.get(started.id)!;
    expect(done.status).toBe("completed");
    expect(done.provider?.configured).toBe(true);
    expect(JSON.stringify(done)).not.toContain(canary);
  });

  it("device_code notify then completes without prompt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-device-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const deviceCode = "DEVICE-CODE-CANARY-ABCD";
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        interaction.notify({
          type: "device_code",
          userCode: deviceCode,
          verificationUri: "https://example.test/device",
        });
        await new Promise((r) => setTimeout(r, 20));
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() =>
      Boolean(
        sessions.get(started.id)?.events.some((e) => e.type === "device_code"),
      ),
    );
    const mid = sessions.get(started.id)!;
    expect(
      mid.events.find((e) => e.type === "device_code") &&
        (mid.events.find((e) => e.type === "device_code") as {
          userCode: string;
        }).userCode,
    ).toBe(deviceCode);

    await waitFor(() => sessions.get(started.id)?.status === "completed");
    expect(sessions.get(started.id)?.provider?.authKind).toBe("oauth");
  });

  it("select prompt answers with option id", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-select-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let chosen: string | undefined;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        chosen = await interaction.prompt({
          type: "select",
          message: "Pick domain",
          options: [
            { id: "corp", label: "Corporate" },
            { id: "pers", label: "Personal" },
          ],
        });
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() => sessions.get(started.id)?.pendingPrompt?.type === "select");
    sessions.answer(started.id, "corp");
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    expect(chosen).toBe("corp");
  });

  it("rejects a second concurrent oauth session", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-409-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        await interaction.prompt({ type: "text", message: "hold" });
      },
    });
    const ctx = makeTestContext(runtime);

    const first = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() => sessions.get(first.id)?.pendingPrompt !== undefined);
    await expect(
      sessions.start(root, "oauth-provider", ctx),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("cancel rejects pending prompt and marks cancelled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-cancel-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let loginRejected = false;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        try {
          await interaction.prompt({ type: "secret", message: "token" });
        } catch {
          loginRejected = true;
          throw new Error("aborted");
        }
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() => sessions.get(started.id)?.pendingPrompt !== undefined);
    const cancelled = sessions.cancel(started.id);
    expect(cancelled.status).toBe("cancelled");
    await waitFor(() => loginRejected);
    expect(sessions.get(started.id)?.status).toBe("cancelled");
  });

  it("CredentialSynchronizationError becomes completed with warning", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-sync-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const runtime = createFakeRuntime({
      onLogin: async () => {
        throw new CredentialSynchronizationError(
          "oauth-provider",
          "login",
          {
            type: "oauth",
            refresh: "r",
            access: "a",
            expires: Date.now() + 60_000,
          },
          { cause: new Error("sync failed") },
        );
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    const done = sessions.get(started.id)!;
    expect(done.status).toBe("completed");
    expect(done.warning?.message).toMatch(/catalog sync failed/i);
    expect(done.warning?.message).toMatch(/without disconnecting/i);
    expect(done.provider?.configured).toBe(true);
  });

  it("auth_url + aborted manual_code (loopback wins) completes without error", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-race-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let promptRejected = false;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        interaction.notify({
          type: "auth_url",
          url: "https://example.test/oauth",
          instructions: "Open and sign in",
        });
        const promptAbort = new AbortController();
        const pending = interaction.prompt({
          type: "manual_code",
          message: "Paste redirect URL",
          placeholder: "https://...",
          signal: promptAbort.signal,
        });
        await new Promise((r) => setTimeout(r, 15));
        promptAbort.abort();
        await pending.catch(() => {
          promptRejected = true;
        });
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() => {
      const s = sessions.get(started.id);
      return s?.pendingPrompt?.type === "manual_code";
    });
    await waitFor(() => sessions.get(started.id)?.pendingPrompt === undefined);
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    const done = sessions.get(started.id)!;
    expect(promptRejected).toBe(true);
    expect(done.status).toBe("completed");
    expect(done.error).toBeUndefined();
    expect(done.provider?.configured).toBe(true);
    expect(done.events.some((e) => e.type === "auth_url")).toBe(true);
  });

  it("login throw fails with generic message and no secret echo", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-fail-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const secret = "SUPER-SECRET-TOKEN-FAIL";
    const runtime = createFakeRuntime({
      onLogin: async () => {
        throw new Error(`provider exploded: ${secret}`);
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    await waitFor(() => sessions.get(started.id)?.status === "failed");
    const failed = sessions.get(started.id)!;
    expect(failed.error?.message).toBe("Provider login failed");
    expect(JSON.stringify(failed)).not.toContain(secret);
  });

  const codexMethodPrompt = {
    type: "select" as const,
    message: "Select OpenAI Codex login method:",
    options: [
      { id: "browser", label: "Browser login (default)" },
      { id: "device_code", label: "Device code login (headless)" },
    ],
  };

  it("local select that offers device_code still waits for the operator", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-local-method-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let chosen: string | undefined;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        chosen = await interaction.prompt(codexMethodPrompt);
        if (chosen === "device_code") {
          interaction.notify({
            type: "device_code",
            userCode: "LOCAL-CODE",
            verificationUri: "https://example.test/device",
          });
        }
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx);
    expect(started.hosted).toBe(false);
    await waitFor(
      () => sessions.get(started.id)?.pendingPrompt?.type === "select",
    );
    expect(chosen).toBeUndefined();
    expect(
      sessions.get(started.id)?.pendingPrompt?.options?.map((option) => option.id),
    ).toEqual(["browser", "device_code"]);
    sessions.answer(started.id, "browser");
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    expect(chosen).toBe("browser");
  });

  it("hosted select that offers device_code is answered without a method choice", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-hosted-device-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let chosen: string | undefined;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        chosen = await interaction.prompt(codexMethodPrompt);
        await new Promise((r) => setTimeout(r, 20));
        if (chosen === "device_code") {
          interaction.notify({
            type: "device_code",
            userCode: "HOSTED-CODE",
            verificationUri: "https://example.test/device",
          });
        }
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx, {
      hosted: true,
    });
    expect(started.hosted).toBe(true);
    await waitFor(() =>
      Boolean(
        sessions.get(started.id)?.events.some((event) => event.type === "device_code"),
      ),
    );
    const mid = sessions.get(started.id)!;
    expect(mid.pendingPrompt).toBeUndefined();
    expect(chosen).toBe("device_code");
    await waitFor(() => sessions.get(started.id)?.status === "completed");
  });

  it.each([false, true])("keeps Anthropic's browser sign-in without asking for a method (hosted: %s)", async (hosted) => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-anthropic-method-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let chosen: string | undefined;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        chosen = await interaction.prompt({
          type: "select",
          message: "Select Anthropic login method:",
          options: [
            { id: "browser", label: "Browser login (default)" },
            { id: "copy_code", label: "Copy code login (headless)" },
          ],
        });
      },
    });
    const started = await sessions.start(root, "oauth-provider", makeTestContext(runtime), { hosted });
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    expect(chosen).toBe("browser");
  });

  it("hosted does not auto-answer a select that has no device_code option", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-hosted-other-"));
    writeCredentialSourceToFile(root, "sf_owned");
    let chosen: string | undefined;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        chosen = await interaction.prompt({
          type: "select",
          message: "Account type",
          options: [
            { id: "enterprise", label: "Enterprise" },
            { id: "personal", label: "Personal" },
          ],
        });
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx, {
      hosted: true,
    });
    await waitFor(
      () => sessions.get(started.id)?.pendingPrompt?.type === "select",
    );
    expect(chosen).toBeUndefined();
    sessions.answer(started.id, "personal");
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    expect(chosen).toBe("personal");
  });

  it("hosted device-code failure falls back to browser login", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-hosted-fallback-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const canary = "PASTE-URL-CANARY-hosted";
    const methods: string[] = [];
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        const method = await interaction.prompt({
          type: "select",
          message: "Select OpenAI Codex login method:",
          options: [
            { id: "browser", label: "Browser login (default)" },
            { id: "device_code", label: "Device code login (headless)" },
          ],
        });
        methods.push(method);
        if (method === "device_code") {
          throw new Error(
            "OpenAI Codex device code login is not enabled for this server. Use browser login or verify the server URL. SECRET-LEAK",
          );
        }
        interaction.notify({
          type: "auth_url",
          url: "https://example.test/oauth",
          instructions: "Open and sign in",
        });
        const pasted = await interaction.prompt({
          type: "manual_code",
          message: "Paste redirect URL",
          placeholder: "https://...",
        });
        if (pasted !== canary) throw new Error("wrong answer");
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx, {
      hosted: true,
    });
    await waitFor(
      () => sessions.get(started.id)?.pendingPrompt?.type === "manual_code",
    );
    const mid = sessions.get(started.id)!;
    expect(methods).toEqual(["device_code", "browser"]);
    expect(mid.status).toBe("running");
    expect(mid.pendingPrompt?.type).toBe("manual_code");
    expect(
      mid.events.some(
        (event) =>
          event.type === "info" &&
          event.message === DEVICE_CODE_UNAVAILABLE_MESSAGE,
      ),
    ).toBe(true);
    expect(DEVICE_CODE_UNAVAILABLE_MESSAGE).toMatch(
      /Device code login is not available/,
    );
    expect(JSON.stringify(mid)).not.toContain("SECRET-LEAK");
    expect(JSON.stringify(mid)).not.toContain(canary);

    sessions.answer(started.id, canary);
    await waitFor(() => sessions.get(started.id)?.status === "completed");
    const done = sessions.get(started.id)!;
    expect(done.status).toBe("completed");
    expect(done.error).toBeUndefined();
    expect(JSON.stringify(done)).not.toContain(canary);
    expect(JSON.stringify(done)).not.toContain("SECRET-LEAK");
  });

  it("hosted login still fails when device code fails for another reason", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-hosted-other-fail-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const secret = "DEVICE-BODY-SECRET";
    let calls = 0;
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        calls += 1;
        await interaction.prompt({
          type: "select",
          message: "Select OpenAI Codex login method:",
          options: [
            { id: "browser", label: "Browser login (default)" },
            { id: "device_code", label: "Device code login (headless)" },
          ],
        });
        throw new Error(`OpenAI Codex device code request failed with status 500: ${secret}`);
      },
    });
    const ctx = makeTestContext(runtime);

    const started = await sessions.start(root, "oauth-provider", ctx, {
      hosted: true,
    });
    await waitFor(() => sessions.get(started.id)?.status === "failed");
    const failed = sessions.get(started.id)!;
    expect(calls).toBe(1);
    expect(failed.error?.message).toBe("Provider login failed");
    expect(JSON.stringify(failed)).not.toContain(secret);
  });

  it("rejects unknown and non-oauth providers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-bad-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const ctx = makeTestContext(createFakeRuntime());
    await expect(
      sessions.start(root, "missing", ctx),
    ).rejects.toBeInstanceOf(ProviderAuthError);
    await expect(
      sessions.start(root, "key-only", ctx),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("two managers are isolated", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-oauth-isolated-"));
    writeCredentialSourceToFile(root, "sf_owned");
    const runtime = createFakeRuntime({
      onLogin: async (_id, _type, interaction) => {
        await interaction.prompt({ type: "text", message: "hold" });
      },
    });
    const ctx = makeTestContext(runtime);
    const managerA = createOAuthLoginSessionManager();
    const managerB = createOAuthLoginSessionManager();

    const started = await managerA.start(root, "oauth-provider", ctx);
    await waitFor(() => managerA.get(started.id)?.pendingPrompt !== undefined);

    expect(managerB.get(started.id)).toBeUndefined();
    const startedB = await managerB.start(root, "oauth-provider", ctx);
    expect(startedB.status).toBe("running");
    managerA.cancel(started.id);
    managerB.cancel(startedB.id);
  });
});
