## Your checks

The scripts above cover the deterministic part. Do not repeat what passed. `e2e/coverage.yaml` says what each feature is checked by.

1. Run `git diff main --stat` and note which features changed. Check those first.
2. Triage every item under "To triage". Read its evidence, then decide: a Stageflow bug, a weak model, or a provider problem. For a `flaky` item, decide whether the first miss could have been Stageflow. Re-run one scenario with `npm run e2e -- --only <id> --no-build --keep`.
3. For each changed feature, write a new pipeline through the Host's MCP endpoint (`<url>/mcp`, same bearer token), run it and check the result. See `docs/working-against-a-host.md`.
4. Open the console at the Host URL. Walk runs, the pipeline editor, memories, evals and agents. Look for load errors and broken layouts.
5. Try Workshop and Guide chat.
6. If browser stages or the stage sandbox changed, test them by hand (`docs/docker.md`).

Write findings to `agent-findings.md` next to this file: what you tried, what happened, and the evidence. When you find a reproducible bug, add a scenario for it under `e2e/scenarios/`. Remove the Host when you finish.
