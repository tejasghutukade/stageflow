# Telemetry relay

The Cloudflare Worker behind `https://telemetry.stage-flow.dev/batch`. Stageflow Hosts that opted in to [product telemetry](../../docs/telemetry.md) send their batches here, without any key. The Worker:

- accepts `POST /batch` only, up to 64 KiB and 100 events;
- rate-limits by connecting IP (30 requests a minute) and never stores or logs the IP;
- keeps only events listed in `src/allowlist.json` (generated from the registry in `src/telemetry/registry.ts`) and, within them, only listed properties: an unknown event is dropped, an unknown property is stripped and the rest of the event is kept;
- forces `$ip: null` and `$process_person_profile: false`;
- adds the PostHog project key from the `POSTHOG_PROJECT_KEY` secret and forwards to PostHog Cloud (EU).

It is not part of the npm package. Its logic is tested by `tests/telemetry.relay.test.ts` in the main suite.

## Change the registry

```bash
npx tsx scripts/generate-telemetry-relay-allowlist.ts
```

Then redeploy before releasing a Stageflow version that sends the new event, otherwise the relay drops it. A new property on an existing event is stripped until the relay is redeployed, so the event still counts but the new field is missing.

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

## Known limitations

The endpoint is public and takes no credential, because any credential a Host carries would ship in the npm package. Anyone can post events that pass the registry check with made-up Install IDs and skew the counts. They cannot read anything, send content (every property is an enum, number or boolean), or reach PostHog directly. The rate limit, the size limits and the strict validation keep the damage to data quality. If abuse shows up, raise the Worker's rate limit strictness or add Cloudflare WAF rules in front of it before considering per-install tokens.
