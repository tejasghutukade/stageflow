// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TELEMETRY_PROMPT_VERSION } from "../telemetry/telemetryApi";
import type { TelemetryHostState } from "../telemetry/telemetryPanelModel";
import {
  SettingsPrivacyTelemetryPanel,
  SettingsPrivacyTelemetryPanelView,
} from "./SettingsPrivacyTelemetryPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushPanel() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const registry = [
  {
    name: "host_started",
    description: "Host process started.",
    properties: [
      {
        name: "version",
        type: "enum" as const,
        description: "Stageflow version",
        optional: false,
        values: ["1.0.0"],
      },
    ],
  },
];

const base: TelemetryHostState = {
  enabled: false,
  storedEnabled: false,
  locked: null,
  forcedOn: false,
  installId: "11111111-1111-4111-8111-111111111111",
  promptedVersion: null,
  decidedAt: null,
  recent: [],
  registry,
};

function renderView(overrides: Partial<Parameters<typeof SettingsPrivacyTelemetryPanelView>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(SettingsPrivacyTelemetryPanelView, {
      loading: false,
      loadError: null,
      state: base,
      toggleBusy: false,
      toggleError: null,
      resetConfirm: false,
      resetBusy: false,
      resetError: null,
      onToggle: () => {},
      onResetRequest: () => {},
      onResetConfirm: () => {},
      onResetCancel: () => {},
      ...overrides,
    }),
  );
}

describe("SettingsPrivacyTelemetryPanelView", () => {
  it("renders the registry from the API", () => {
    const html = renderView();
    expect(html).toContain("host_started");
    expect(html).toContain("Host process started.");
    expect(html).toContain("data-testid=\"telemetry-registry\"");
  });

  it("shows an empty recent list when telemetry is off", () => {
    const html = renderView();
    expect(html).toContain("Telemetry is off — nothing has been queued or sent.");
    expect(html).toContain("data-testid=\"telemetry-recent-empty\"");
  });

  it("shows recent events when enabled", () => {
    const html = renderView({
      state: {
        ...base,
        enabled: true,
        recent: [
          {
            name: "heartbeat",
            properties: { day: "2026-01-01" },
            state: "queued",
            at: "2026-01-01T12:00:00.000Z",
          },
        ],
      },
    });
    expect(html).toContain("heartbeat");
    expect(html).toContain("queued");
    expect(html).toContain("data-testid=\"telemetry-recent\"");
  });

  it("disables the toggle and shows env lock reason", () => {
    const html = renderView({
      state: { ...base, locked: "env" },
    });
    expect(html).toContain("An environment variable locks telemetry off.");
    expect(html).toContain('disabled=""');
    expect(html).toContain("data-testid=\"telemetry-lock-notice\"");
  });

  it("disables the toggle and shows ci lock reason", () => {
    const html = renderView({
      state: { ...base, locked: "ci" },
    });
    expect(html).toContain("CI=true locks telemetry off.");
  });

  it("shows forced-on notice and keeps the toggle on", () => {
    const html = renderView({
      state: { ...base, enabled: true, forcedOn: true },
    });
    expect(html).toContain("STAGEFLOW_TELEMETRY=1 forces telemetry on.");
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('disabled=""');
  });

  it("shows toggle write errors", () => {
    const html = renderView({ toggleError: "Telemetry consent is locked" });
    expect(html).toContain("Telemetry consent is locked");
    expect(html).toContain("data-testid=\"telemetry-toggle-error\"");
  });

  it("shows inline reset confirmation", () => {
    const html = renderView({ resetConfirm: true });
    expect(html).toContain("Reset install ID? Past and future events will not be linked.");
    expect(html).toContain("data-testid=\"telemetry-reset-confirm\"");
    expect(html).not.toContain("data-testid=\"telemetry-reset-request\"");
  });

  it("shows the install id and reset errors in confirmation", () => {
    const html = renderView({
      resetConfirm: true,
      resetError: "disk full",
      state: {
        ...base,
        installId: "22222222-2222-4222-8222-222222222222",
      },
    });
    expect(html).toContain("22222222-2222-4222-8222-222222222222");
    expect(html).toContain("disk full");
  });
});

describe("SettingsPrivacyTelemetryPanel toggle", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.unstubAllGlobals();
  });

  it("includes promptedVersion in the toggle PUT body", async () => {
    const putBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/telemetry" && init?.method === "PUT") {
          putBodies.push(String(init.body));
          return Response.json({
            ...base,
            enabled: true,
            decidedAt: "2026-01-02T00:00:00.000Z",
            promptedVersion: TELEMETRY_PROMPT_VERSION,
          });
        }
        if (url === "/api/telemetry") {
          return Response.json(base);
        }
        return new Response("not found", { status: 404 });
      }),
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(SettingsPrivacyTelemetryPanel));
    });
    await vi.waitFor(() => {
      expect(host!.querySelector('[data-testid="telemetry-toggle"]')).not.toBeNull();
    });

    const toggle = host.querySelector('[data-testid="telemetry-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });

    expect(putBodies).toHaveLength(1);
    expect(JSON.parse(putBodies[0]!)).toEqual({
      enabled: true,
      promptedVersion: TELEMETRY_PROMPT_VERSION,
    });
  });

  it("keeps the new toggle state when the follow-up read fails", async () => {
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/telemetry" && method === "PUT") {
          return Response.json({
            enabled: true,
            storedEnabled: true,
            locked: null,
            forcedOn: false,
            installId: base.installId,
            promptedVersion: TELEMETRY_PROMPT_VERSION,
            decidedAt: "2026-01-02T00:00:00.000Z",
          });
        }
        if (url === "/api/telemetry" && method === "GET") {
          gets += 1;
          if (gets === 1) {
            return Response.json({
              ...base,
              recent: [
                {
                  name: "heartbeat",
                  properties: { day: "2026-01-01" },
                  state: "queued",
                  at: "2026-01-01T12:00:00.000Z",
                },
              ],
            });
          }
          return Response.json({ error: "read failed" }, { status: 500 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(SettingsPrivacyTelemetryPanel));
    });
    await vi.waitFor(() => {
      expect(host!.querySelector('[data-testid="telemetry-toggle"]')).not.toBeNull();
    });

    const toggle = host.querySelector('[data-testid="telemetry-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    await vi.waitFor(() => {
      expect(gets).toBeGreaterThan(1);
      expect(host!.querySelector('[data-testid="telemetry-toggle"]')?.getAttribute("aria-checked")).toBe(
        "true",
      );
    });
    await flushPanel();

    expect(host!.querySelector('[data-testid="telemetry-toggle-error"]')).toBeNull();
    expect(host!.querySelector('[data-testid="telemetry-load-error"]')).toBeNull();
    expect(host!.textContent).toContain("host_started");
    expect(host!.textContent).toContain("heartbeat");
  });

  it("keeps the previous toggle state when the write fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/telemetry" && method === "PUT") {
          return Response.json({ error: "consent write failed", code: "TELEMETRY_FAILED" }, { status: 400 });
        }
        if (url === "/api/telemetry" && method === "GET") {
          return Response.json(base);
        }
        return new Response("not found", { status: 404 });
      }),
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(SettingsPrivacyTelemetryPanel));
    });
    await vi.waitFor(() => {
      expect(host!.querySelector('[data-testid="telemetry-toggle"]')).not.toBeNull();
    });

    const toggle = host.querySelector('[data-testid="telemetry-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    await vi.waitFor(() => {
      expect(host!.querySelector('[data-testid="telemetry-toggle-error"]')?.textContent).toContain(
        "consent write failed",
      );
    });

    expect(host!.querySelector('[data-testid="telemetry-toggle"]')?.getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(host!.querySelector('[data-testid="telemetry-install-id"]')?.textContent).toBe(base.installId);
  });
});

describe("SettingsPrivacyTelemetryPanel reset", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.unstubAllGlobals();
  });

  it("shows the new install id when the follow-up read fails", async () => {
    const nextId = "33333333-3333-4333-8333-333333333333";
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/telemetry/reset-id" && method === "POST") {
          return Response.json({
            enabled: false,
            storedEnabled: false,
            locked: null,
            forcedOn: false,
            installId: nextId,
            promptedVersion: null,
            decidedAt: null,
          });
        }
        if (url === "/api/telemetry" && method === "GET") {
          gets += 1;
          if (gets === 1) return Response.json(base);
          return Response.json({ error: "read failed" }, { status: 500 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(SettingsPrivacyTelemetryPanel));
    });
    await vi.waitFor(() => {
      expect(host!.querySelector('[data-testid="telemetry-reset-request"]')).not.toBeNull();
    });

    const request = host.querySelector('[data-testid="telemetry-reset-request"]') as HTMLButtonElement;
    await act(async () => {
      request.click();
    });
    const confirm = host.querySelector('[data-testid="telemetry-reset-confirm-btn"]') as HTMLButtonElement;
    await act(async () => {
      confirm.click();
    });
    await vi.waitFor(() => {
      expect(gets).toBeGreaterThan(1);
      expect(host!.querySelector('[data-testid="telemetry-install-id"]')?.textContent).toBe(nextId);
    });
    await flushPanel();

    expect(host!.querySelector('[data-testid="telemetry-reset-error"]')).toBeNull();
    expect(host!.querySelector('[data-testid="telemetry-load-error"]')).toBeNull();
    expect(host!.textContent).toContain("host_started");
  });
});
