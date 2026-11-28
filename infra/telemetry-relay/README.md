# Telemetry relay

The Cloudflare Worker behind `https://telemetry.stage-flow.dev/batch`. Stageflow Hosts that opted in to [product telemetry](../../docs/telemetry.md) send their batches here, without any key. The Worker:

- accepts `POST /batch` only, up to 64 KiB and 100 events;
- rate-limits by connecting IP (30 requests a minute) and never stores or logs the IP;
- keeps only events and properties listed in `src/allowlist.json`, which is generated from the registry in `src/telemetry/registry.ts`, and drops everything else;
- forces `$ip: null` and `$process_person_profile: false`;
- adds the PostHog project key from the `POSTHOG_PROJECT_KEY` secret and forwards to PostHog Cloud (EU).

It is not part of the npm package. Its logic is tested by `tests/telemetry.relay.test.ts` in the main suite.

## Change the registry

```bash
npx tsx scripts/generate-telemetry-relay-allowlist.ts
```

Then redeploy before releasing a Stageflow version that sends the new event, otherwise the relay drops it.

## Deploy

From this folder, with a Cloudflare account that owns the `stage-flow.dev` zone:

```bash
npx wrangler login
npx wrangler secret put POSTHOG_PROJECT_KEY   # the phc_ project key from PostHog (EU)
npx wrangler deploy
```

`wrangler deploy` creates the `telemetry.stage-flow.dev` custom domain and its certificate, plus a `telemetry.stage-flow.dev/*` route. The zone also has a `*.stage-flow.dev/*` route to the `stageflow-edge` Worker, which would otherwise catch this hostname; the more specific route wins. Worker observability is off so request details are not kept.

Check it:

```bash
curl -i -X POST https://telemetry.stage-flow.dev/batch \
  -H 'content-type: application/json' \
  -d '{"batch":[{"event":"heartbeat","distinct_id":"00000000-0000-4000-8000-000000000000","properties":{}}]}'
# 204 No Content, and a heartbeat shows up in PostHog
```
