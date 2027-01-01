---
layout: default
title: Console - Settings
---

# Settings

`#/settings`, reached from the footer of the app rail. A left nav lists six sections; the content is centered.

When the Host finds a newer stable release, the rail footer also shows **Update available · vX** (with a dot). Open it to read release notes, check again, or skip that version. It stays hidden when you are up to date, checks are off, or you skipped the offer — use **Settings → Updates** to unskip or turn checks back on. While an npm global update runs, the rail shows **Updating…** with the current step.

| Section | What it does |
|---------|--------------|
| [General](#general) | Workshop model and disk usage |
| [Providers](#providers) | Model providers |
| [Concurrency](#concurrency) | Agent slots |
| [MCP server](#mcp-server) | How a client reaches this console over MCP |
| [Project MCP](#project-mcp) | MCP servers and their secrets and sign-ins |
| [Notifications](#notifications) | Desktop notifications |
| [Updates](#updates) | Version checks, skipped offers, and one-click update |
| [Privacy & telemetry](#privacy--telemetry) | Anonymous usage counts |

The console is dark; there is no theme picker. If a request is rejected, the control-token dialog shows the token file path from the Host (`cat <path>`). The token is printed on first start; later starts reuse it and print the file path. If the logs don't show it (for example after a restart, when the token is reused), run `docker exec <container> cat /data/control-token`.

## General

The **Workshop model** (see [Workshop Author, Model](workshop.md#model)) and how much disk the runs use and how much is free on the volume.

## Providers

Connect and inspect Pi model providers. **Connect** opens the API key field when the provider takes a key; a provider that also has a browser sign-in (OpenRouter, for example) shows **Sign in with <provider> instead** next to it, and a provider with only a browser sign-in starts it directly. A connected provider's **Provider actions** menu has Replace API key, Sign in again and Disconnect (which asks for confirmation). See [Providers](providers.md#console).

## Concurrency

**Agent slots**: how many agent sessions (stage sessions and chat agents) may be alive at once, set with the Decrease and Increase controls. A stage waiting on you still holds its slot.

## MCP server

The address a client points at to use this console process as an MCP server (`<console-origin>/mcp` while `sf ui` is running). The client sends `Authorization: Bearer <token>`; the token is in `~/.stageflow/control-token` (Docker: `docker exec <container> cat /data/control-token`). When the Host has `STAGEFLOW_PUBLIC_URL`, the address shown starts from it instead of the address in your browser. On a workspace managed by a hosting platform (`STAGEFLOW_PLATFORM_URL` set), the control token is not used: the screen drops the token field and the snippet carries an `Authorization` header placeholder for an API key from the platform's dashboard. See [MCP](mcp.md).

**Toolsets.** A bare URL loads only the core tools (author, run, watch, gates). Use the checkboxes to add toolsets for agents, evals, connections, memories, and the rest; the panel copies the matching URL and a `.cursor/mcp.json` snippet. Core is always included. Reconnect the client after changing the URL — the tool list is fixed for the session. Choices are not saved on the Host. Names and parse rules: [MCP — Toolsets](mcp.md#toolsets).

## Project MCP

The tool servers agents and stages can use. The panel has two parts. Full reference (formats, secret rules, OAuth, security): [MCP servers](mcp-servers.md).

- **Project MCP**: the server list. Servers from the project `.mcp.json` are read-only here; servers saved from the console (stored on the Host, not in the project) can be added (**Add server**, or paste a snippet from the server's docs), edited and removed. **Check** connects and lists the server's tools; **Sign in** runs the OAuth flow for servers that need it, asking for a client id and secret when the provider does not register clients by itself (agents and Check use it, pipeline stages do not); **Sign out** drops it.
- **MCP secrets**: values for the `${NAME}` placeholders in server configs. Stored on the Host and never shown again. Enter a value to set or replace it; remove to delete.

## Updates

**Check for Stageflow releases:** the on/off switch writes the Host `updateCheckEnabled` setting. It is disabled when an environment variable (`STAGEFLOW_UPDATE_CHECK=0`), CI, a managed console, or a source checkout turns checks off.

The panel shows the current and latest version, when the Host last checked, **Check now**, and **Unskip** when you skipped the current offer. **Release notes and update** opens the same update panel as the rail footer (preflight, one-click install for npm global, manual commands for other install types). Details: [Updates](updates.md).

## Notifications

One switch: **Desktop notification when a gate opens** (system notification or off). It covers both pipeline gates ("Stage waiting on you") and agent approvals ("Agent waiting on you"). The browser asks for permission when you turn it on; if it is blocked the section says so. A held stage or pending approval is invisible if the console tab is closed.

## Privacy & telemetry

Anonymous product telemetry, off unless you turn it on. Full reference: [Product telemetry](telemetry.md).

- **Share anonymous usage counts**: the on/off switch. When an environment variable or CI locks the setting, or `STAGEFLOW_TELEMETRY=1` forces it on, the switch is disabled and says why.
- **What can be sent**: every event and property the Host is allowed to send, read from the Host's registry.
- **Recent events**: the latest events this Host queued or sent. Empty while telemetry is off.
- **Install ID**: the random ID your events carry. **Reset** gives you a new one and keeps your on/off choice.
