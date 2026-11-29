import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getAuthStatus,
  listProviders,
  loginWithApiKey,
  logoutProvider,
  makeMutationLock,
  type ProviderAuthContext,
  type ProviderAuthRuntime,
} from "../src/agent/providerAuth.js";
import { withTypesafeProvider } from "../src/agent/typesafeProvider.js";
import { resolveTypesafeKey } from "../src/evals/triage/credentials.js";
import { TYPESAFE_PROVIDER_ID } from "../src/evals/triage/constants.js";
import { resolveCredentialBinding } from "../src/runtime/credentialBinding.js";
import { writeCredentialSourceToFile } from "../src/runtime/settingsFile.js";

const roots: string[] = [];

afterEach(async () => {
  const prev = process.env.STAGEFLOW_CREDENTIAL_HOME;
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
  if (prev === undefined) delete process.env.STAGEFLOW_CREDENTIAL_HOME;
  else process.env.STAGEFLOW_CREDENTIAL_HOME = prev;
});

function stubRuntime(): ProviderAuthRuntime {
  return {
    getProviders: () => [],
    getProvider: () => undefined,
    getProviderAuthStatus: () => ({ configured: false }),
    listCredentials: async () => [],
    checkAuth: async () => undefined,
    login: async () => {
      throw new Error("unexpected login");
    },
    logout: async () => {
      throw new Error("unexpected logout");
    },
  };
}

function makeCtx(runtime: ProviderAuthRuntime): ProviderAuthContext {
  return { createRuntime: async () => runtime, lock: makeMutationLock() };
}

async function prepareRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-typesafe-provider-"));
  roots.push(root);
  const creds = path.join(root, "creds");
  await mkdir(creds, { recursive: true });
  process.env.STAGEFLOW_CREDENTIAL_HOME = creds;
  writeCredentialSourceToFile(root, "sf_owned");
  return root;
}

describe("TypeSafe provider listing and auth", () => {
  it("withTypesafeProvider inserts TypeSafe with api_key login", () => {
    const merged = withTypesafeProvider([
      { id: "openai", name: "OpenAI", supportsApiKey: true, supportsOauth: false },
    ]);
    expect(merged.map((p) => p.id)).toEqual(["openai", TYPESAFE_PROVIDER_ID]);
    expect(merged.find((p) => p.id === TYPESAFE_PROVIDER_ID)).toMatchObject({
      name: "TypeSafe",
      supportsApiKey: true,
      supportsOauth: false,
    });
  });

  it("listProviders always includes TypeSafe when Pi omits env-only providers", async () => {
    const root = await prepareRoot();
    const listed = await listProviders(root, makeCtx(stubRuntime()));
    expect(listed.providers.some((p) => p.id === TYPESAFE_PROVIDER_ID)).toBe(
      true,
    );
    const status = listed.providers.find((p) => p.id === TYPESAFE_PROVIDER_ID);
    expect(status).toMatchObject({
      name: "TypeSafe",
      supportsApiKey: true,
      supportsOauth: false,
    });
  });

  it("login stores the key in auth.json; logout clears stored copy", async () => {
    const root = await prepareRoot();
    const ctx = makeCtx(stubRuntime());
  const secret = "typesafe-test-key-U5-not-real";
    const before = await getAuthStatus(root, TYPESAFE_PROVIDER_ID, ctx);
    expect(before).toMatchObject({
      providerId: TYPESAFE_PROVIDER_ID,
      configured: false,
      authKind: "none",
    });

    const afterLogin = await loginWithApiKey(
      root,
      TYPESAFE_PROVIDER_ID,
      secret,
      ctx,
    );
    expect(afterLogin).toMatchObject({
      providerId: TYPESAFE_PROVIDER_ID,
      configured: true,
      authKind: "api_key",
    });
    expect(JSON.stringify(afterLogin)).not.toContain(secret);

    const authPath = resolveCredentialBinding(root).authPath;
    expect(await readFile(authPath, "utf8")).toContain(secret);
    expect(resolveTypesafeKey(root).key).toBe(secret);

    const afterLogout = await logoutProvider(root, TYPESAFE_PROVIDER_ID, ctx);
    expect(afterLogout.configured).toBe(false);
    expect(JSON.stringify(await readFile(authPath, "utf8"))).not.toContain(
      secret,
    );
  });
});