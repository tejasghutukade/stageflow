# Migration: curated stage environment (Slot 6)

**If your stage needed it, declare it.**

Stages no longer inherit the Host process environment. The child sees an exact-name allowlist (PATH, locale, proxy/CA, computed cache vars, Slot 2 binding vars) plus only secrets you declare on the stage. `STAGEFLOW_HOME` is not copied. Paths a stage needs under that directory are passed as their own values. An unsandboxed stage still runs as the operator and can read `~/.stageflow`.

## What breaks

- Ambient `$MY_API_BASE`, `$CI`, `$NPM_TOKEN`, authenticated `gh` via operator `$HOME`, or undeclared proxy vars in stage `bash` / `verify`
- `.mcp.json` `${VAR}` interpolation that previously resolved from Host ambient env

## Migration

1. **Credentials** — add `secrets:` on the stage (or pipeline entry). GitHub tokens default to `GIT_ASKPASS` + a materialised file (not raw env). Use `{ name: GITHUB_TOKEN, as: env }` when a tool requires the env var (emits a WARN); askpass remains set so plain HTTPS `git` still authenticates via the helper (not URL-embedded tokens).
2. **Non-secret Host vars** — prefer `STAGEFLOW_STAGE_ENV_ALLOW=FOO,BAR` on the Host.
3. **Stopgap** — `STAGEFLOW_STAGE_ENV_PASSTHROUGH=all` restores ambient vars minus the permanent denylist (control/read tokens, provider keys, undeclared registry secrets). It WARN logs every launch and is removed after two minor releases (target stated in the warning).
4. **MCP** — declare secrets with `as: env` when servers need `${TOKEN}` in env, or use `${TOKEN:-}` defaults. Helper-only `GITHUB_TOKEN` grants do **not** put the value in the curated env for MCP interpolation; `{ as: env }` does (and still sets askpass for git).
5. **Verify** — commands run under `bash -c` (not `/bin/sh`). Install `bash` on PATH.

Provider model auth still travels by `authPath`. A stage whose model is `cursor/...` also receives host `CURSOR_API_KEY` when that variable is set. The Cursor extension reads that variable inside the stage process.

`STAGEFLOW_STAGE_EXECUTION=inprocess` (the default) runs a Pi stage's model loop in the Host. It gives the stage the same curated environment as `process` mode: every `bash` command, `command` verify check, stage MCP server and the browser environment get that environment, never the Host's. Model credentials stay in the Host: the loop opens its model only through the Host's model access, and the stage environment carries no provider variable and no auth file path. Abandon, cancel and timeout abort the session and kill each tool process group the stage started.

What `inprocess` does not give is crash and memory isolation: a crash or a memory-hungry session affects the whole Host, and a stage shares the Host's OS user. To get a worker child process per stage back, set `STAGEFLOW_STAGE_EXECUTION=process` and restart the Host. `process` is deprecated: it stays for one release, and the Host logs one deprecation line when it is set.

Stages whose adapter runs its own tool loop use a stage worker in every mode: the Claude backend (`agent: claude`) and `cursor/...` models. They still receive their credentials in their environment. Stageflow logs `stage.inprocess.worker` once per attempt when this happens.
