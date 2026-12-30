import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { acceptWebhook } from "../src/runtime/webhookAccept.js";
import type { TriggerFile } from "../src/types/trigger.js";

const SECRET = "webhook-test-secret-please-ignore";

function sign(body: Buffer | string, secret: string, scheme: "hex" | "base64" = "hex"): string {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  return crypto.createHmac("sha256", secret).update(bytes).digest(scheme);
}

function trigger(overrides: Partial<TriggerFile> = {}): TriggerFile {
  return {
    id: "webhook-dynamic",
    pipeline: "hello",
    kind: "event",
    enabled: true,
    event: {
      source: "webhook",
      match: { action: "opened" },
      config: { secretRef: "WEBHOOK_SECRET", header: "X-Signature" },
    },
    ...overrides,
  };
}

function accept(
  body: string,
  headers: Record<string, string | string[] | undefined>,
  definition: TriggerFile = trigger(),
  env: NodeJS.ProcessEnv = { WEBHOOK_SECRET: SECRET },
) {
  return acceptWebhook({
    trigger: definition,
    rawBody: Buffer.from(body),
    headers,
    env,
    now: () => 1_700_000_000_000,
  });
}

describe("acceptWebhook", () => {
  it("returns not_configured when signing config or the secret is missing", async () => {
    const body = "{}";
    expect(
      (await accept(body, {}, trigger({ event: { source: "webhook" } }))).kind,
    ).toBe("not_configured");
    expect(
      (await accept(body, {}, trigger(), {})).kind,
    ).toBe("not_configured");
    expect(
      (await accept(body, {}, trigger(), {
        WEBHOOK_SECRET: SECRET,
        WEBHOOK_SECRET_FILE: "/tmp/also-set",
      })).kind,
    ).toBe("not_configured");
  });

  it("returns bad_signature for a missing, empty, or wrong signature", async () => {
    const body = JSON.stringify({ action: "opened" });
    expect((await accept(body, {})).kind).toBe("bad_signature");
    expect((await accept(body, { "x-signature": "" })).kind).toBe("bad_signature");
    expect((await accept(body, { "x-signature": sign(body, "other") })).kind).toBe("bad_signature");
    expect(
      (await accept(body, { "x-signature": [sign(body, "other"), sign(body, SECRET)] })).kind,
    ).toBe("bad_signature");
  });

  it("accepts a hex signature, including a sha256= prefix and the first of multiple header values", async () => {
    const body = JSON.stringify({ action: "opened", number: 11 });
    const signature = sign(body, SECRET);
    expect((await accept(body, { "x-signature": signature })).kind).toBe("fire");
    expect((await accept(body, { "x-signature": `sha256=${signature}` })).kind).toBe("fire");
    expect((await accept(body, { "x-signature": [signature, "ignored"] })).kind).toBe("fire");
  });

  it("verifies a base64 scheme when configured", async () => {
    const body = JSON.stringify({ action: "opened" });
    const definition = trigger({
      event: {
        source: "webhook",
        match: { action: "opened" },
        config: { secretRef: "WEBHOOK_SECRET", header: "x-signature", scheme: "base64" },
      },
    });
    expect((await accept(body, { "x-signature": sign(body, SECRET, "hex") }, definition)).kind).toBe(
      "bad_signature",
    );
    expect((await accept(body, { "x-signature": sign(body, SECRET, "base64") }, definition)).kind).toBe(
      "fire",
    );
  });

  it("returns bad_json after a valid signature when the body is not a JSON object", async () => {
    const malformed = "{not valid json";
    const arrayBody = "[1]";
    const nullBody = "null";
    expect(await accept(malformed, { "x-signature": sign(malformed, SECRET) })).toEqual({
      kind: "bad_json",
      error: "Invalid JSON body",
    });
    expect(await accept(arrayBody, { "x-signature": sign(arrayBody, SECRET) })).toEqual({
      kind: "bad_json",
      error: "Invalid JSON body: expected an object",
    });
    expect(await accept(nullBody, { "x-signature": sign(nullBody, SECRET) })).toEqual({
      kind: "bad_json",
      error: "Invalid JSON body: expected an object",
    });
    expect((await accept(malformed, { "x-signature": sign(malformed, "other") })).kind).toBe(
      "bad_signature",
    );
  });

  it("treats an empty body as an empty object", async () => {
    const definition = trigger({
      task: "my-task",
      event: {
        source: "webhook",
        config: { secretRef: "WEBHOOK_SECRET", header: "x-signature" },
      },
    });
    expect(await accept("", { "x-signature": sign("", SECRET) }, definition)).toEqual({ kind: "fire" });
  });

  it("returns no_match when the payload fails the event filter", async () => {
    const body = JSON.stringify({ action: "closed", number: 9 });
    expect(await accept(body, { "x-signature": sign(body, SECRET) })).toEqual({ kind: "no_match" });
  });

  it("fires a catalog task without shaping a dynamic task", async () => {
    const body = JSON.stringify({ action: "opened", number: 7 });
    const definition = trigger({
      id: "webhook-catalog",
      task: "my-task",
      event: {
        source: "webhook",
        config: { secretRef: "WEBHOOK_SECRET", header: "x-signature" },
      },
    });
    expect(await accept(body, { "x-signature": sign(body, SECRET) }, definition)).toEqual({
      kind: "fire",
    });
  });

  it("shapes a dynamic task from the payload when the trigger has no catalog task", async () => {
    const body = JSON.stringify({ action: "opened", number: 11 });
    expect(await accept(body, { "x-signature": sign(body, SECRET) })).toEqual({
      kind: "fire",
      task: {
        id: "webhook-dynamic-webhook-1700000000000",
        goal: 'Handle webhook event for trigger "webhook-dynamic"',
        input: { action: "opened", number: 11 },
      },
    });
  });
});

describe("acceptWebhook with store: secretRef", () => {
  const storeTrigger = () =>
    trigger({ event: { source: "webhook", config: { secretRef: "store:trigger.webhook-dynamic.secret", header: "X-Signature" } } });
  const reader = (values: Record<string, string>) => ({ get: async (name: string) => values[name] });
  const run = (body: string, headers: Record<string, string>, secrets?: { get(name: string): Promise<string | undefined> }) =>
    acceptWebhook({ trigger: storeTrigger(), rawBody: Buffer.from(body), headers, env: { WEBHOOK_SECRET: "env-value" }, secrets });

  it("verifies against the store entry, not the environment", async () => {
    const secrets = reader({ "trigger.webhook-dynamic.secret": SECRET });
    const body = JSON.stringify({ action: "opened" });
    expect((await run(body, { "x-signature": sign(body, SECRET) }, secrets)).kind).toBe("fire");
    expect((await run(body, { "x-signature": sign(body, "other") }, secrets)).kind).toBe("bad_signature");
    expect((await run(body, { "x-signature": sign(body, "env-value") }, secrets)).kind).toBe("bad_signature");
  });

  it("is not_configured when the entry is missing, there is no store, or the name is malformed", async () => {
    expect((await run("{}", {}, reader({}))).kind).toBe("not_configured");
    expect((await run("{}", {})).kind).toBe("not_configured");
    const bad = trigger({ event: { source: "webhook", config: { secretRef: "store:bad name", header: "X-Signature" } } });
    expect(
      (await acceptWebhook({ trigger: bad, rawBody: Buffer.from("{}"), headers: {}, env: {}, secrets: reader({ "bad name": "x" }) })).kind,
    ).toBe("not_configured");
  });
});
