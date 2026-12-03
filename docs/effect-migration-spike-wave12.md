---
layout: default
title: Effect migration spike, wave 12
---

# Effect migration spike, wave 12

Route families that still live inline in `src/server/http.ts`. Dispatch to a module in wave 11 is not this spike. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

`http.ts` is large. A package edits only the branch for its pathnames. It does not reformat the file and does not move a route into a new file. Awaited work in that branch uses `runEffect` of `Effect.tryPromise`. Existing `instanceof` handling stays in that branch. Status codes and JSON keys stay. Do not edit `src/index.ts` or `ui/`.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave12.md.
Do that package only. Do not edit other pathname branches.
```

| Order | Package | Pathnames | Starts when |
| --- | --- | --- | --- |
| 1 | L1 | `GET /api/runs`, `GET /api/runs/…` | Wave 11 is in |
| 2 | L2 | `POST /api/runs`, `POST /api/runs/gc` | L1 |
| 3 | L3 | `POST /api/backup`, `POST /api/restore`, `GET /api/export` | L2 |
| 4 | L4 | `POST /api/projects`, `GET /api/catalog/roots` | L3 |
| 5 | L5 | `POST /api/catalog/validate`, `GET /api/catalog/file`, `GET /api/catalog/files`, `PUT /api/catalog/file` | L4 |
| 6 | L6 | `GET/POST /api/tasks`, `POST /api/tasks/import`, `GET /api/pipelines`, `GET/POST /api/stages` | L5 |

### Shared change

**Owns.** The `if` branch for those pathnames in `src/server/http.ts`, and the helpers in that file that only that branch calls.

**Change.** I/O in the branch goes through `runEffect`. `PipelineValidationError` is still 400 with `{ error, validation }`. `PipelinePreflightError` is still 400 with `toNetworkBody()`. Backup, restore, and export still do not return a filesystem path in the JSON. Catalog validate still returns the existing finding codes.

**Leave.** Every other pathname. `createHttpHost.ts` except an import if the branch cannot otherwise see `runEffect`. Route modules from wave 11.

**Verify.** The `tests/server.*.test.ts` or `tests/cli.*.test.ts` file that hits that pathname. For L2 also `tests/mcp.startRunParity.test.ts --hookTimeout 60000`. `npm run typecheck`.

**Done.** The response status and body keys for that pathname are unchanged.

## After L6

Stop. Further pathnames that remain inline in `http.ts` are named in a later pass by reading the file again. They are not guessed here. Store reads are [wave 13](effect-migration-spike-wave13.md).
