# End-to-end verification

One command builds the Docker image from your checkout, starts a separate Host, runs fixed scenarios with real models through OpenRouter, and writes a report plus a brief for an agent.

```bash
npm run e2e                  # full suite
npm run e2e -- --suite boot  # no model calls, no key needed
npm run e2e -- --list        # every scenario
npm run e2e -- --only memory-across-runs,memory-cards --no-build --keep
```

It needs Docker with 8 GB free in its VM (the image is about 3 GB and each test volume about 1.2 GB) and Node 22. It does not use your own Host, its data volume, port 3847 or `~/.stageflow`.

## Key setup

1. Create a **dedicated** key at <https://openrouter.ai/settings/keys> and give it a low credit limit, for example $5. A key without a limit is refused: stages run model-written shell commands in the same container as the key.
2. Buy at least $10 of credit once. Free models then allow 1000 requests a day instead of 50, and the full suite does not fit in 50.
3. If the canary reports a data-policy error for free models, allow free endpoints at <https://openrouter.ai/settings/privacy>.
4. `export OPENROUTER_API_KEY=…`, or `npm run e2e -- --env-file <file>`.

Only the repository's example catalogs are sent to the models. Free models may log prompts.

## Models and cost

A full run takes roughly 300 model requests, so the 1000 free requests a day cover about three runs; after that it runs on paid models (measured at $0.09 for a full run on 2026-12-28).

`models.yaml` lists free models, then paid ones. A run uses free models first and moves to paid ones when the free quota runs out or a free model cannot do the job. Paid spend stops at `--max-cost-usd` (default $0.50; `0` means free only).

## Results

| Verdict | Meaning |
|---|---|
| `pass` | Every check held. `flaky` means a model missed once before it passed. |
| `fail` | Stageflow did something wrong, or the reference model could not do the job twice. |
| `inconclusive` | A provider error, or no model was allowed to try. |

Exit code 0: all passed. 1: a failure. 2: setup error. 3: something was inconclusive or skipped.

Output goes to `.scratch/e2e/<time>/`: `report.json`, `AGENT.md` (the brief), `evidence/`, `build.log`, `container.log`. After a failure, or with `--keep`, the Host stays up and the brief says how to reach and remove it.

## Adding a scenario

Add it under `scenarios/`, list it in `coverage.yaml`, and reuse an example catalog when one fits. Assert on run records, API responses and files, not on model prose. Use `didAct` when a check depends on the model doing something, and `check` when a failure would be Stageflow's.
