# CLAUDE.md

Read [AGENTS.md](AGENTS.md) first; it is the guidance for this repository.

## Tests

- Rely on CI for the full test suite. Do not run `npm test` (the whole suite) locally; it is slow and CI shards it on every pull request.
- Locally, run `npm run typecheck` and only the tests relevant to your change, for example `npx vitest run tests/<file>.test.ts`. Use `npm run ui:test` for UI changes.
- After opening the PR, check CI for the rest and fix what it reports.
