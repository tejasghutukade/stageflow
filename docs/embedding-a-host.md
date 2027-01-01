# Embedding a Host

Added in Stageflow **0.73.34**.

`stageflow/host` starts a Host inside your own program, on stores and model access you supply. The Host serves the same things `sf ui` serves: the HTTP API, the operator console, `/mcp`, and the control-token and Host-header checks. Any store you leave out is the local one `sf ui` uses, so you can swap one store at a time and keep the console and CLI working.

The option names on this page are semver-stable from 0.73.34.

## Start a Host

```ts
import { createHost } from "stageflow/host";

const host = await createHost({
  stores: { run, runEvents, revisions, timers, inboundEvents, artifacts, agents },
  blobs,
  modelAccess,
  listen: { host: "127.0.0.1", port: 3847 },
});

console.log(host.url, host.mcpUrl);
// ...
await host.close();
```

`createHost` resolves once the Host is listening and has resumed the runs it found in the stores.

## Options

| Option | What it is | When left out |
|--------|------------|---------------|
| `stores.run` | `RunStore`: runs, stages and attempts | SQLite at `$STAGEFLOW_HOME/state.db` |
| `stores.runEvents` | `RunEventStore`: the next engine's event log (`SF_ENGINE=next`) | The run store's own log. Only the SQLite store keeps one |
| `stores.revisions` | `RevisionStore`: pipeline and agent revisions that runs pin, and channels | The run store's `revisions` |
| `stores.timers` | `TimerStore`: schedule triggers, GitHub polls, agent schedules | SQLite, or in memory when `stores.run` is given |
| `stores.inboundEvents` | `InboundEventStore`: webhook and agent delivery dedupe. The retention sweep (`gc`) prunes events older than 30 days through its `prune`, for every owner that has a run or a registered project | SQLite, or in memory when `stores.run` is given |
| `stores.emailTriggers` | `EmailTriggerStorePort`: the project's email trigger rules, evaluation receipts and dispatches. Must pass `defineEmailTriggerStoreConformance`; `MemoryEmailTriggerStore` keeps them in memory (since 0.73.63) | SQLite under `$STAGEFLOW_HOME/email-triggers`, or in memory when `stores.run` is given and is not SQLite |
| `stores.artifacts` | `ArtifactStorePort`: artifact rows behind every artifact path: publish, list, versions, content, delete, refresh and origin approvals over the API and `/mcp`, what stages and agents publish, and run expiry of indexed artifacts. The files a stage's success envelope declares are indexed here whatever run store you pass; a run store used without the Host calls `indexDeclaredDeliverables` (or wraps itself with `withDeclaredArtifactIndex`) from `stageflow/kernel`. Content goes to `blobs` (since 0.73.42) | SQLite when `stores.run` is SQLite; otherwise in memory, and the Host logs `artifact.store_memory` once at start because those artifacts do not survive a restart |
| `stores.agents` | `AgentStorePort`: project agents. Definitions, revisions, sessions, messages, turns, approvals, deliveries, spans and eval scores behind every `/api/agents` route, agent chat and public web chat, agent schedules and inbound agent messages (`/api/agent-inbound/<id>`). See [Project agents](#project-agents) | SQLite when `stores.run` is SQLite; otherwise the Host has no agents, and those routes answer `503 agent.store_unavailable` |
| `stores.authorSessions` | `AuthorSessionStorePort`: Agent Author sessions and their unsaved drafts, per owner (`/api/agent-author`). Must pass `defineAuthorSessionStoreConformance`; `MemoryAuthorSessionStore` keeps them in memory | Files under `$STAGEFLOW_HOME/agents/author-sessions`, another owner's under `$STAGEFLOW_HOME/owners/<digest>/agents/author-sessions` |
| `stores.drafts` | `DraftStorePort`: Workshop chat sessions, builds and autosaves, Guide threads and the Workshop model of owners other than the Host owner; also Agent Author sessions when `stores.authorSessions` is left out. One JSON record per owner, kind and id. Builds and autosaves belong to a project root, so the Host saves them all as its Host owner's. Files already on disk are not copied into it. Must pass `defineDraftStoreConformance`; `MemoryDraftStore` keeps them in memory, and `createFileDraftStore()` is the default files, with the Host owner's where the default keeps them (since 0.73.90) | Files under `$STAGEFLOW_HOME`: `workshop/`, `guide/threads`, and another owner's under `owners/<digest>/` |
| `stores.memories` | `MemoryStorePort`: memories (each one's cover, cards and the copy kept before the last write), per owner. The console, `/mcp`, catalog and draft validation, a run's stages (in the Host or in a stage worker) and agent sessions all use it. Must pass `defineMemoryStoreConformance`; `InMemoryMemoryStore` keeps them in memory, `createFileMemoryStore(home)` is the default | Folders under `$STAGEFLOW_HOME/memories`, another owner's under `$STAGEFLOW_HOME/memories/.owners/<owner id>` |
| `stores.identity` | `{ store: IdentityStorePort, settings: IdentitySettingsStore }`: managed consumer identity's database (people, sessions, bindings; checked by `defineIdentityStoreConformance`, `MemoryIdentityStore`) and each owner's settings (on or off, engine, order API address; checked by `defineIdentitySettingsStoreConformance`, `MemoryIdentitySettingsStore`), for every owner. The Host reads every owner's settings at start, and a setup change answers once it is saved. The order API credential and signing key go to `secrets` | Per owner, a SQLite database and `settings.json` under `$STAGEFLOW_HOME` |
| `stores.catalog` | `CatalogDefinitionStore`: live pipeline, task, trigger, eval and dataset files, per owner. Used when `pipelineDefinitions`, `taskDefinitions`, `triggerDefinitions` or `evalDefinitions` is `"store"`. Must keep a dataset of up to 50 MB. Must pass `defineCatalogDefinitionStoreConformance`; `MemoryCatalogDefinitionStore` keeps them in memory | SQLite on the run store, or memory with an injected run store that has none |
| `stores.config` | `HostConfigStore`: channel connections, A2A configuration, the console's MCP servers and email accounts, per owner. See [Host configuration](#host-configuration) (since 0.73.73) | `connections.yaml`, `a2a.yaml`, `mcp/.mcp.json` and each project's `.stageflow/email-accounts.json` |
| `stores.mcpGrants` | `McpGrantStore`: MCP sign-ins (OAuth grants and pending sign-ins), per owner and server name, encrypted by the Host. Needs `secrets`. See [MCP sign-ins](#mcp-sign-ins) (since 0.73.95) | Files under `$STAGEFLOW_HOME/agent/mcp-oauth-encrypted`, for the local owner only |
| `stores.sends` | `SendLedgerStore`: what the Host has sent over channels and email, per owner, so nothing is sent twice. See [Sends and mailbox progress](#sends-and-mailbox-progress) (since 0.73.75) | Each project's `.stageflow/channel-sends.json` and `email-submissions.json` |
| `stores.mailboxes` | `MailboxStore`: how far each mailbox was read and the received events that go with it, per owner (since 0.73.75) | Each project's `.stageflow/email-events.json` |
| `blobs` | `BlobStore` that holds artifact content (namespace `artifacts`) and A2A artifact content (namespace `a2a-artifacts`). It must accept both namespaces (since 0.73.40) | Files under `$STAGEFLOW_HOME/artifacts` and `$STAGEFLOW_HOME/a2a-artifacts` |
| `secrets` | `SecretSource`: every secret the Host is given, for every owner. See [Secrets](#secrets) (since 0.73.70) | Files under `$STAGEFLOW_CREDENTIAL_HOME` and `$STAGEFLOW_HOME/secrets` |
| `modelAccess` | `ModelAccess`, how the Host and its stages open model runtimes. See [Model access](#model-access) | The local implementation, with credentials under `$STAGEFLOW_CREDENTIAL_HOME` |
| `builtinTools` | The built-in file and shell tools stages get. See [Built-in tools](#built-in-tools) | All of `read`, `bash`, `write`, `edit`, `grep`, `find`, `ls` |
| `agent` | `StagePort` that runs the stage attempts whose loop runs in the Host | The Pi stage port, on `modelAccess`. Claude stages and `cursor/...` models never use it: they run in the stage worker |
| `listen` | `{ host, port }` | `127.0.0.1` and port 3847. Port `0` picks a free port |
| `rootDir` | Project root that runs default to | The project that contains `cwd` |
| `cwd` | Where the Host resolves its Stageflow context | `process.cwd()` |
| `allowedHosts` | Host-header allow list | Read from the environment, as `sf ui` does |
| `controlTokens` | Bearer tokens the API and `/mcp` accept. With them, `/api/auth-hint` names no token file (`source: "operator"`), and the console's token prompt asks the user to get the token from the operator of this Host | Read from the environment and `$STAGEFLOW_HOME` |
| `uiDistDir` | Built console assets | The package's `dist/ui` |
| `resolveOwner` | Who owns each request and trigger. Not called for public web chat (`/api/public/chat/`), which runs as the owner of the agent its slug names. It may also name the person asking and narrow what they may do ([Who is asking](#who-is-asking)). See [Several owners](#several-owners) | Every request belongs to the local owner |
| `agentRoots` | `() => Promise<Array<{ owner, projectRoot }>>`: the project roots whose agents run on schedules and answer public web chat, with the owner of each. It replaces the default list. See [Agents of several owners](#agents-of-several-owners) | The Host owner's default agent root, then every owner's registered projects (`POST /api/projects`) |
| `defaultProjectRoot` | `(owner) => string \| undefined`: the project root an owner other than the Host owner gets for agents, functions, channels and catalog writes when a request names no `project_root`. That owner then does not see the workspace catalog ([Catalog of several owners](#catalog-of-several-owners)). It is created if missing and registered for that owner on first use. See [Agents of several owners](#agents-of-several-owners) | Only the Host owner has a default root; another owner must name one, or is refused with `400 project_root_required` |
| `functionDefinitions` | `"files"` or `"store"`: where function definitions live ([Where function definitions live](#where-function-definitions-live)). With `"store"`, the current revision in `stores.run.functions` is each function's definition, and the Host writes the `functions/` files from it | `"files"`: `functions/<id>.function.*` in its project root |
| `agentDefinitions` | `"files"` or `"store"`: where agent definitions live ([Where agent definitions live](#where-agent-definitions-live)). With `"store"`, the current revision in `stores.agents` is each agent's definition and no file is written or needed | `"files"`: `agents/<id>.agent.yaml` in its project root |
| `pipelineDefinitions` | `"files"` or `"store"`: where pipeline definitions live ([Where catalog definitions live](#where-catalog-definitions-live)). With `"store"`, catalog files live in `stores.catalog` and the Host writes the project's files from it | `"files"`: `*.pipeline.yaml` and the files a pipeline reads, in its project root |
| `taskDefinitions` | `"files"` or `"store"`: where task definitions live ([Where catalog definitions live](#where-catalog-definitions-live)). With `"store"`, `*.task.yaml` files live in `stores.catalog` | `"files"`: `*.task.yaml` in its project root |
| `triggerDefinitions` | `"files"` or `"store"`: where trigger definitions live ([Where catalog definitions live](#where-catalog-definitions-live)). With `"store"`, `*.trigger.yaml` files live in `stores.catalog`, so schedules keep firing after the disk is replaced (since 0.73.68) | `"files"`: `*.trigger.yaml` in its project root |
| `evalDefinitions` | `"files"` or `"store"`: where evals and their datasets live ([Where catalog definitions live](#where-catalog-definitions-live)). With `"store"`, `*.eval.yaml` and `*.dataset.jsonl`, `.json` and `.csv` files live in `stores.catalog` (since 0.73.68) | `"files"`: in its project root |
| `webChat` | `{ generatedSlugsOnly?: boolean }`. With `generatedSlugsOnly`, the Host mints every public web chat link: a `web_chat.slug` an author or an agent file chooses that is not the agent's current link is refused (`web_chat.slug_not_generated`), and `slug: ""` still rotates it. `STAGEFLOW_WEB_CHAT_GENERATED_SLUGS=1` does the same | Authors may choose a link, as long as no other agent holds it |
| `fileChoice` | Whether users choose where what they create is saved. With `false` the console asks for no folder or file name and shows no file paths, and the Host picks them from the item's id without writing over anything: a pipeline saved in the Workshop gets its own folder, tasks go in `tasks/`, triggers in `triggers/` (or the first folder the manifest names for them), stages and pipelines made over the API together at the project root (or the first folder the manifest names for pipelines). A run saved as a pipeline and task follows the manifest's folders too. The API and MCP tools then accept a create with no `directory`, `pipeline_directory`, `filename` or `pipelineFilename`; one that is given is still used. Reported as the `file_choice` capability (since 0.73.83) | `true`: the user picks, as on a local Host, where people edit the files |
| `hostProfile` | What the console shows about an owner's workspace: its name, its MCP address and its help and account links ([Host profile](#host-profile), since 0.73.93) | None: the console is as on a local Host |
| `env` | Environment the Host reads its configuration from. `SF_ENGINE` is always read from `process.env` | `process.env` |

The interfaces, their in-memory implementations and their conformance suites come from `stageflow/kernel` and `stageflow/conformance` ([Kernel interfaces](kernel-interfaces.md)). Test your own store against its suite before you pass it here.

The handle `createHost` returns has `url`, `mcpUrl`, `port`, `store` (the run store the Host serves) and `manager`.

## Model access

Provider credentials are read from `$STAGEFLOW_CREDENTIAL_HOME` (default `~/.stageflow`), not from `$STAGEFLOW_HOME`. A `modelAccess` you pass replaces them everywhere: the model catalog, provider auth, judges, the operator agent, and every Pi stage, including a stage that waited for an answer and then continues (since 0.73.41). Each stage call opens its runtime with `purpose: "stage"` and the run's owner.

If you pass your own `agent`, build it on the same model access, or its stages will use the local credentials:

```ts
import { createHost, createPiStagePort } from "stageflow/host";

const host = await createHost({ modelAccess, agent: createPiStagePort({ modelAccess }) });
```

## Built-in tools

Every stage gets `read`, `bash`, `write`, `edit`, `grep`, `find` and `ls` unless the Host names a shorter list (since 0.73.77):

```ts
const host = await createHost({ builtinTools: ["read", "grep", "find", "ls"] });
```

A tool left out is not registered for the session and not named in the stage prompt, on the Pi and Claude backends, in the Host and in the stage worker. An `agent` you pass receives the list as `StageRunInput.builtinTools`; the Pi and Claude ports honor it, and a port of your own has to. Stage tools (`emit_stage_envelope`, `write_stage_artifact`, `edit_stage_artifact` and the rest), MCP tools, functions and agent sessions are not affected. A `cursor/...` stage fails when any built-in tool is left out: Cursor runs its own file and shell tools, which this list cannot take away. A stage with a `browser:` fails when `bash` is left out, and a stage skill or system prompt that asks for a tool you removed has to be changed by its author. An unknown name makes `createHost` throw `CreateHostError`.

## Secrets

By default the Host keeps the secrets it is given in files, so a Host whose disk is replaced loses them. Pass `secrets` to keep them in your own store:

```ts
const host = await createHost({ stores, secrets: myVaultSource });
```

The Host then reads and writes no secret file, for any owner. The source holds, by owner and namespace:

| Namespace | What it holds |
|-----------|---------------|
| `channels` | Channel connection secrets, trigger secrets, and the SHA-256 digests of A2A caller tokens |
| `identity` | Consumer identity's order API credential and signing key |
| `mcp` | Console MCP secrets. Names are environment variable names; a value may have several lines and be up to 16 KB |
| `cursor` | The Cursor key (`api-key`). The Host only reads it |

- The Host reads a secret each time it needs one and never caches it, so a value you rotate or delete takes effect on the next read. Every use is a call to your source.
- `setMany` must be atomic: channel connections and the order API setup change several secrets at once and undo them together.
- An error that is not a `SecretSourceError` reaches the Host as `SECRET_STORAGE_FAILED`. Its message is dropped, because it could hold a value or an address.
- Unlike the files, your source may serve the `mcp` and `cursor` namespaces for every owner. Refuse an owner with `SECRET_OWNER_UNSUPPORTED`.
- `env:` references in `connections.yaml` are read from the Host's environment as before, for the local owner only, and only while it is the Host owner ([Secrets of several owners](#secrets-of-several-owners)).
- Secrets already in files are not copied into your source.
- Do not serve one owner's consumer identity from two Hosts at once. The Hosts do not tell each other about an order API change, so one could send the new credential to the old address.

Test your source with `defineSecretSourceConformance`. `MemorySecretSource` (`stageflow/kernel`) keeps secrets in memory, for tests. Provider credentials (`agent/auth.json`, `models.json`) are not secrets of this kind: pass `modelAccess`. MCP sign-ins stay in `agent/mcp-oauth-encrypted` unless you pass `stores.mcpGrants` ([MCP sign-ins](#mcp-sign-ins)).

## Host configuration

By default the Host keeps what was set up in it in files, so a Host whose disk is replaced loses it. Pass `stores.config` to keep it in your own store (since 0.73.73). Each value is the text the file holds, so formats and limits are the same. A store keeps one text per owner and key:

| Key | What the text is | File when left out |
|-----|------------------|--------------------|
| `connections` | Channel connections (`connections.yaml`) | `$STAGEFLOW_HOME/connections.yaml`, the project's, or `STAGEFLOW_CONNECTIONS_FILE`; another owner's `owners/<digest>/connections.yaml` |
| `a2a` | A2A configuration (`a2a.yaml`) | The project's, `$STAGEFLOW_HOME/a2a.yaml` or `STAGEFLOW_A2A_CONFIG`; another owner's `owners/<digest>/a2a.yaml` |
| `mcp` | Console MCP servers (`.mcp.json`) | `$STAGEFLOW_HOME/mcp/.mcp.json`; another owner's `owners/<digest>/mcp/.mcp.json` |
| `email-accounts:<project key>` | One project's email accounts | `.stageflow/email-accounts.json` in the project. Kept for the Host owner |

- `get` answers the text or `undefined`. `put(owner, key, text, { expected })` takes the text the caller last read (`undefined` when there was none) and throws `HostConfigStoreError("HOST_CONFIG_CONFLICT")` when it changed, so the comparison and the write must be one atomic step. `delete` removes a text.
- An error that is not a `HostConfigStoreError` reaches the Host as `HOST_CONFIG_STORAGE_FAILED`, and its message is dropped.
- With a store given, the files above are neither read nor written, project-root `connections.yaml` and `a2a.yaml` included, for every owner. Files already on disk are not copied into the store.
- The texts name secrets and hold none. Pass `secrets` too, or the values they name stay on disk ([Secrets](#secrets)).
- A project key is derived from the project's absolute path, and the email accounts text names that path, so a redeployed Host finds its accounts when its `rootDir` is the same.
- A relative `project_root` in an A2A publication is resolved against the Host's `rootDir`. Publications saved through the API hold absolute paths.
- A running Host keeps what it has read of the connections, A2A configuration and email accounts, and reads them again after its own changes. A change made to the store by something else, a second Host on it included, is not picked up until the Host restarts (MCP servers are read on each use).

Test your store with `defineHostConfigStoreConformance` from `stageflow/conformance`. `MemoryHostConfigStore` (`stageflow/kernel`) keeps the texts in memory, for tests.

## MCP sign-ins

By default a sign-in to a remote MCP server is a file under `$STAGEFLOW_HOME/agent/mcp-oauth-encrypted`, encrypted with `secrets/mcp-oauth.key`, and only the local owner can make one. Pass `stores.mcpGrants` to keep sign-ins in your own store (since 0.73.95). Then every owner signs in to its own URL servers, and a Host whose disk is replaced keeps them.

```ts
interface McpGrantStore {
  get(owner: OwnerScope, server: string): Promise<string | undefined>;
  put(owner: OwnerScope, server: string, text: string, options: { expected: string | undefined }): Promise<void>;
  delete(owner: OwnerScope, server: string): Promise<void>;
}
```

- One text per owner and server name holds the grant and any pending sign-in. `put` compares `expected` with the stored text and writes in one atomic step, and otherwise throws `McpGrantStoreError("MCP_GRANT_CONFLICT")`. That makes a pending sign-in single-use (it also runs out after five minutes), keeps one refresh of a token at a time across processes, and lets a sign-out win against both.
- An error that is not a `McpGrantStoreError` reaches the Host as `MCP_GRANT_STORAGE_FAILED`, and its message is dropped.
- The store sees ciphertext only (AES-256-GCM, bound to the owner and server name). `createHost` refuses `stores.mcpGrants` without `secrets`: the key is an `mcp` secret of each owner named `STAGEFLOW_MCP_GRANT_KEY_<id>`, made on first use. Your source must accept and list that name. It is never listed, changed or filled into anything by the console, and no stage can be granted it. To rotate, add a key with a greater id (ids sort by age); keep the older ones, which still open what they sealed. Losing a key loses the sign-ins it sealed, and each owner signs in again.
- A sign-in applies to a server entry with the same URL it was made for. An owner keeps one per server name.
- With a store, the sign-in files are neither read nor written and nothing is moved from them: sign in again once.
- Stages still run in the Host: as with any injected store, the stage worker is not available. Starting, completing and removing a sign-in need the `manage` scope.

The Host makes the OAuth requests itself, with the MCP SDK, instead of through the MCP adapter, and puts the token on the adapter's requests. Two differences from the files: a server must publish authorization server metadata, and nothing listens on the loopback return address, so you always paste the address back. An owner other than the Host owner may set only `oauth.clientId`, `oauth.clientSecret` and `oauth.scope`, as plain values or its own `${NAME}` secrets: a client it registered with the provider (since 0.73.97). The Host's [return address and client id](mcp-servers.md#return-address-and-client-id) apply to every owner. Give them as `createHost({ mcpSignIn: { returnAddress, clientMetadataUrl } })` or in the environment; a platform that receives the browser on its own address passes the full address to `POST /api/project-mcp/:name/oauth/complete`.

Test your store with `defineMcpGrantStoreConformance` from `stageflow/conformance`. `MemoryMcpGrantStore` (`stageflow/kernel`) keeps the texts in memory, for tests.

## Sends and mailbox progress

Before a channel message or an email goes out, the Host records that it is about to send it, so a resumed stage or a retried tool call never sends twice. It also records how far each mailbox was read. By default both are files in the project, so a Host whose disk is replaced can send a message again, or repeat or miss mail. Pass `stores.sends` and `stores.mailboxes` to keep them in your own stores (since 0.73.75).

```ts
const host = await createHost({ stores: { ...stores, sends: mySendLedger, mailboxes: myMailboxes } });
```

`SendLedgerStore` serves channels and email. A record is keyed by owner, `kind` (`channel` or `email`), `scope` (the project root), `accountId` (the email account or channel connection) and `operationKey`. It holds a hash of the message and the provider's receipt, never the message text.

- `reserve(owner, key, reservation)` inserts a pending record, or answers the one the key has, however old. It must be one atomic step: of callers with the same key, one gets `reserved: true`. The message goes out only after it has resolved with that. If it fails, nothing is sent and the tool gets `CHANNEL_STORAGE_FAILED` or `EMAIL_STORAGE_FAILED`. Throw `SendLedgerStoreError("SEND_LEDGER_FULL")` to refuse a new key. The Host then calls `prune` and asks once more, so a full store need not remove its expired records inside `reserve`; a second refusal is `*_RESOURCE_LIMIT`.
- Keep `reservedBy` and `createdAt` as given: who reserved the record and when.
- `settle(owner, key, operationId, outcome)` replaces the record's state, receipt and error. An email with a sent copy is settled twice.
- `list` answers the records of one owner, kind and scope. `prune(owner, of, before)` removes the finished records reserved before `before`; `sendRecordPrunable` says which those are. A pending or unknown send, or one whose sent copy is, is never removed.
- A record that is still pending when the same send is asked for again, and that this Host is not sending at that moment, is `CHANNEL_SEND_OUTCOME_UNKNOWN` or `EMAIL_SEND_OUTCOME_UNKNOWN`. It is never resent, whichever Host reserved it.

`MailboxStore` keeps one text per owner and scope (the project root), as `email-events.json` holds it: folder progress and the received events, saved together. `put(owner, scope, text, { expected })` takes the text the caller last read (`undefined` when there was none) and throws `MailboxStoreError("MAILBOX_CONFLICT")` when it changed, so the comparison and the write must be one atomic step. After a failed write the Host reads the store again.

- An error that is not a `SendLedgerStoreError` or `MailboxStoreError` is treated as a storage failure, and its message is dropped.
- With a store given, the files it replaces are neither read nor written. Files already on disk are not copied into the store: a Host moved to empty stores no longer knows what it sent before, and starts each mailbox at its newest message.
- A scope is the project's absolute path, so a redeployed Host finds its records when its `rootDir` is the same. Channel sends of an owner other than the Host owner are scoped to that owner's folder under `$STAGEFLOW_HOME`, so keep `$STAGEFLOW_HOME` at the same path too.
- These stores make sends safe across a replaced disk. They do not make two Hosts on the same stores supported.

Test your stores with `defineSendLedgerStoreConformance` and `defineMailboxStoreConformance` from `stageflow/conformance`. `MemorySendLedgerStore` and `MemoryMailboxStore` (`stageflow/kernel`) keep them in memory, for tests.

## The stage worker

Claude stages (`agent: claude`), Cursor models (`cursor/...`) and every stage under the deprecated `STAGEFLOW_STAGE_EXECUTION=process` run in the stage worker, a child process that opens the SQLite store under `$STAGEFLOW_HOME` and the local credentials itself. It would not see your stores or your model access. So when you inject any store (`stores.config`, `stores.sends` and `stores.mailboxes` included), `blobs`, `secrets` or `modelAccess` (since 0.73.41; `secrets` since 0.73.70):

- `createHost` throws `CreateHostError` if `STAGEFLOW_STAGE_EXECUTION=process` is set, in `process.env` or in `env`.
- The Host reports `agent_backend:claude` and `model_provider:cursor` as unavailable (`reason: "not_configured"`), so a pipeline with a Claude or Cursor stage fails validation with `stage.capability_unavailable`, and a stage that reaches launch anyway fails with the same code. A pipeline that sets `agent: pi` under a manifest `agent: claude` runs its stages on the Pi port, on your model access.
- This is per process, not per Host: while any such Host runs, every Host in the process refuses Claude and Cursor stages, including one started with nothing injected. They are offered again once every such Host in the process is closed.

## Stopping and restarting

`close()` stops serving, stops the timer driver and trigger sources, and stops the engine loops. It does not fail or cancel runs in flight, and it does not close stores you passed in: they belong to you. A run store the Host opened itself (no `stores.run`) is closed.

A Host started later on the same stores resumes the runs still marked running. A run on the next engine continues from its event log. A stage that had already finished does not run again; the stage that was running when the first Host stopped is opened again.

## Running on the next engine

With `SF_ENGINE=next`, the next engine reads and writes `stores.runEvents` and projects each event into `stores.run`. If you pass a `stores.run` that keeps no event log and no `stores.runEvents`, `createHost` throws `CreateHostError`.

An event store has to know which runs exist, as the SQLite one reads its `runs` table. To pair the in-memory stores, give `MemoryRunEventStore` the run store:

```ts
import {
  MemoryAgentStore,
  MemoryArtifactStore,
  MemoryBlobStore,
  MemoryInboundEventStore,
  MemoryRevisionStore,
  MemoryRunEventStore,
  MemoryRunStore,
  MemoryTimerStore,
} from "stageflow/kernel";
import { createHost } from "stageflow/host";

const agents = new MemoryAgentStore();
// A channel can point at an agent revision; the memory revision store asks the agent store whether it exists.
const revisions = new MemoryRevisionStore(
  async (owner, projectKey, agentId, revision) =>
    (await agents.getRevision(owner, projectKey, agentId, revision)) !== undefined,
);
const run = new MemoryRunStore({ workspaceRoot: "/tmp/stageflow-runs", revisions });
const host = await createHost({
  stores: {
    run,
    runEvents: new MemoryRunEventStore({ runs: run }),
    revisions,
    timers: new MemoryTimerStore(),
    inboundEvents: new MemoryInboundEventStore(),
    artifacts: new MemoryArtifactStore(),
    agents,
  },
  blobs: new MemoryBlobStore(),
  listen: { port: 0 },
});
```

## Project agents

Agents run on `stores.agents`. Give it any `AgentStorePort` that passes `defineAgentStoreConformance` from `stageflow/conformance`. With it, the Host serves agents whether or not `stores.run` is SQLite, and nothing about agents falls back to SQLite:

- agent state (definitions, revisions, sessions, messages, turns, approvals, deliveries, spans, eval scores) is read and written through `stores.agents`, always with the owner of the request, run or timer;
- agent schedules run on `stores.timers`, the same driver that runs schedule triggers and GitHub polls;
- inbound agent messages and reply deliveries are deduplicated in `stores.inboundEvents`;
- agent channels resolve through `stores.revisions`, and what agents publish goes to `stores.artifacts` and `blobs`. Publishing a channel for an agent (`/api/channels`, MCP `publish_channel`) and publishing an artifact owned by an agent check the agent in `stores.agents`;
- agent turns open their model runtime through `modelAccess`, with no `auth.json`. Every model call of a turn asks for the agent's `model.id`, resolved in the runtime `modelAccess` returns; an id it does not resolve fails the turn with `agent.model_not_found` (422) and an issue `{ path: "model.id", code: "model_not_found" }`, and no call is made. A model call the runtime refuses or fails fails the turn (`agent.backend_unavailable`, with the reason in `message`), as it fails a stage. A failed turn keeps the reason beside its code (`AgentTurn.errorMessage`). Every `openModelRuntime` call says what it serves in `attribution`: `{ runId, attemptId }` for a stage attempt (`attemptId` is `<stage instance id>#<attempt>`), `{ sessionId }` for an agent turn. It is for a `modelAccess` that records usage; the catalog, provider sign-in and judge price lookups leave it out;
- what an agent publishes, the artifacts its chat actions and public web chat read, and the session artifacts an archive purges belong to the owner of the request, or for a schedule fire or a public web chat request the owner of the agent. Other work no request started (startup recovery) runs as the Host owner (`resolveOwner` with `surface: "system"`); channel listeners and reply delivery run as the owner of their agents ([Channels of several owners](#channels-of-several-owners)).

So for agents, agent schedules and web chat on an embedded Host, pass `stores.agents` together with `stores.run`, `stores.revisions`, `stores.timers`, `stores.inboundEvents`, `stores.artifacts`, `blobs` and `modelAccess`.

### Where agent definitions live

By default (`agentDefinitions: "files"`) an agent's definition is its file, `agents/<id>.agent.yaml` in its project root, as for `sf ui`: saves write the file, a file edited by hand becomes a new revision, and a file that is gone archives its agent. A project root must then be writable and survive restarts: a Host that starts on a fresh disk archives every agent on its next sync.

With `createHost({ agentDefinitions: "store" })` the current revision in `stores.agents` is each agent's definition:

- creating, saving, enabling, restoring and archiving an agent writes only the store; no file is written or deleted, and the project root can be read-only or empty;
- a file that is missing, removed or edited changes nothing, so a Host that starts again on a fresh disk keeps every agent as it was;
- a file for an agent id the store has never had is imported once, as when it is added on a local Host; after that the file is ignored;
- an agent's artifact bindings, and the check that a function is still in use before it is deleted, read the stored definition.

### Where function definitions live

By default (`functionDefinitions: "files"`) a function's definition is its file in the project's `functions/` folder: saves write the file, a hand edit becomes a new revision, and a file that is gone deletes its function.

With `createHost({ functionDefinitions: "store" })` the current revision in `stores.run.functions` is each function's definition, and the `functions/` files of every root an owner owns are a copy the Host writes from it:

- at start, when a root is registered, and on every function sync, each stored function's file is written from its current revision: a missing file is restored, a hand edit or a second file in another format is replaced, and a deleted function's file is removed. So a Host that starts on a fresh disk gets every function back, and everything that reads `functions/` (stage and agent function tools, pipeline validation, evals, artifact programs) sees the store;
- a file for a function id the store has never had is imported once, as on a local Host;
- the project root must be writable; it need not survive restarts. A file that cannot be written is logged and the store keeps the function;
- a shared catalog root (several owners registered it) is read as it is: its files are catalog content, not written from anyone's store.

### Where catalog definitions live

By default a pipeline is its `*.pipeline.yaml` and the files it reads, a task its `*.task.yaml`, a trigger its `*.trigger.yaml`, an eval its `*.eval.yaml` and a dataset its `*.dataset.jsonl`, `.json` or `.csv`, in the project root, as for `sf ui`.

Four options move them to `stores.catalog`, each on its own: `pipelineDefinitions`, `taskDefinitions`, `triggerDefinitions` and `evalDefinitions` (evals and datasets), each set to `"store"` in `createHost`. For the kinds you moved:

- the files kept are `stageflow.yaml` (with any of the options), the definition files above, the files a pipeline reads, and files the Host's own catalog writes create or change. Of the datasets, those the eval catalog lists are kept: under `catalog.datasets`, or named by an eval. Other files in the root (CI workflows, agents, functions, `connections.yaml`, and an eval's data file that is not named `*.dataset.*`) are never stored or written;
- a dataset may be up to 50 MB, the limit for loading one. A larger file is logged and stays a plain file. A dataset that has not changed on disk since the last sync is not read again;
- at start (before triggers are first scanned, so a schedule fires with nobody opening the console), when a root is registered, when the catalog, triggers or evals are listed or a file is read, and when a run starts, each stored file of an owned root is written from the store: a missing file is restored and a hand edit is replaced. A Host that starts on a fresh disk gets every stored definition back;
- `stageflow.yaml` is the exception: settings and the kinds still kept as files edit it too, so once the disk has any stored definition, the file wins and is stored. It also wins while the manifest is the only file stored;
- a new definition file, and a file a pipeline starts to read, is imported; after that the store is the truth;
- a console, API or MCP write to a definition updates the store after the file is written;
- a sync never removes a file. Deleting a stored file from disk restores it at the next sync;
- nothing is read or written through a symbolic link;
- the project root must be writable; it need not survive restarts;
- a shared catalog root is read as files, as with functions;
- compiling the same file text from disk or from the store gives the same pipeline revision hash.

Without `stores.catalog` and with an injected run store that has no SQLite database, definitions are kept in memory and do not survive a restart.

Definitions of two owners stay in each owner's rows. A root's files belong to the one owner that registered it, so the files an owner leaves in a root are imported by whoever becomes its sole registrant later. Another owner's catalog reads as missing.

A revision store must also see the agent revisions in `stores.agents`, or publishing an agent channel answers `404 revision.not_found`. The SQLite store reads its own agent tables; `MemoryRevisionStore` takes a lookup, as in the example above.

An artifact store hides the artifacts of eval sessions, and it learns which sessions those are from whoever builds it (see [Kernel interfaces](kernel-interfaces.md)). When you pass both, build your artifact store so it knows the eval sessions your agent store holds; `MemoryArtifactStore` takes `isEvalSession(sessionId)`.

Without `stores.agents` and with a `stores.run` that is not SQLite, the Host has no agents: every `/api/agents` route and `POST /api/agent-inbound/<id>` answers `503 { code: "agent.store_unavailable" }`, and no agent schedule or web chat starts.

### Agents of several owners

A Host serving several owners keeps each owner's agents in a project root of their own, registered with `POST /api/projects` as that owner. Agent chat works for any registered root (`?project_root=`).

**An owner registers folders of its own.** The Host owner may register any folder (`POST /api/projects`, or `STAGEFLOW_ENSURE_PROJECT_ROOTS`). Any other owner is refused with `400 project_root_overlaps` when the folder is, holds or sits inside another owner's folder: a registered root, the Host owner's default agent root or the workspace catalog, or the default root the Host names another owner. Folders are compared as the filesystem spells them, links followed. An owner may register a folder it already registered, and folders inside its own. The answer does not say whose the other folder is. The one exception is the default root the Host names for the owner itself, which may sit inside a Host folder.

The Host knows another owner's default root only once it has served that owner, or while that owner has a registration. It cannot refuse a folder that is the default root of an owner it has never seen; keep default roots under a folder no owner can register, or choose who may call `POST /api/projects`.

Runs, run events and artifacts stay in each owner's scope. Agent definitions, functions and catalog channels are files in a root that a sync reads into one owner's store, so the Host decides whose they are:

| Root | Its owner (agents, functions, channels: read, write, archive) | Every other owner |
|------|------|------|
| The Host owner's default agent root (the Host's `cwd`, or `$STAGEFLOW_HOME/workspace` when `cwd` is not writable) and the workspace catalog (`project_root=workspace`) | The Host owner | Shared catalog |
| A root exactly one owner registered | That owner | Nothing: the root is not one of theirs |
| A root the Host owner registered after another owner, or two owners registered before overlaps were refused | Nobody: it is a shared catalog for each of them | Nothing, unless they registered it too |
| A directory no owner registered | The Host owner, as on a local Host | Nothing |

A **shared catalog** root runs pipelines for every owner that registered it, and its function files run as read-only catalog content under the running owner: a stage that uses one pins and calls it in that owner's store. Nothing there is written for anyone, and no agent or channel file there is read into anyone's store. The Host owner makes one by registering a folder another owner has: that owner's agents and functions there stop syncing (their files and stored history stay). An owner cannot join a folder someone else registered. Content every owner should run belongs in the workspace catalog, which owners without a `defaultProjectRoot` see read-only. `POST /api/projects` is open to trusted local clients only, so the embedding Host decides which owner registers which root.

**Registrations stored before overlaps were refused** stay. Where two owners have the same folder, it is a shared catalog, as before. Where one owner's folder holds or sits inside another's, or is another's named default root, an owner other than the Host owner can still list and run from its folder but writes nothing there (`read_only: true`, `project_root_not_owned`), and no agent, channel or trigger file there is read for it. Remove the registration that should not exist (`DELETE /api/projects`, as the owner that made it) to give the other its folder back.

**Removing a registration** (`DELETE /api/projects?project_root=<abs path>`, trusted local clients only, as the request's owner; `RunStore.removeProject`) removes only that owner's registration, and ownership is read again from the registrations left, by the table above:

- A shared catalog root that one registrant is left with becomes that owner's: its agents, functions and channels there start syncing into that owner's store on the next sync, as if the owner had registered it alone.
- A root no owner registers any more is a directory no owner registered: the Host owner may write there when it names it, and no owner's agents, schedules or triggers are served from it. The removing owner's agents and functions there stop syncing; their files and stored history stay.
- The removing owner can no longer run pipelines from it; its runs, run events and artifacts stay. A root `createHost({ defaultProjectRoot })` names for that owner is registered again on its next use, and a root in `STAGEFLOW_ENSURE_PROJECT_ROOTS` is registered again for the Host owner at every start: remove it from that list too.

Name the root as `POST /api/projects` returned it or as it is listed: the folder need not still exist. The registration stored under exactly that path is removed when there is one; otherwise every registration of that owner whose folder now resolves to the same place is (a folder replaced by a symlink is listed by where it points). An owner that had not registered it gets `404 project_not_registered`; a client that is not trusted local gets `403 remove_project_not_allowed`.

Requests about agents, functions and channels (`/api/agents`, `/api/functions`, `/api/channels`, the MCP agent, function, `publish_channel` and `validate` tools, the agent toolkit and the Guide) need a root their owner owns:

- With no `project_root`, the Host owner gets its default root. Another owner gets the root `createHost({ defaultProjectRoot })` names for it, created and registered on first use; with none, or when that root overlaps a registered folder of another owner, the request is refused with `400 project_root_required` or `400 project_root_not_owned`.
- A named root the owner does not own (another owner's, a shared catalog, the workspace for an owner other than the Host owner) is `400 project_root_not_owned`, or `unknown_project_root` when it is not one of that owner's catalog roots.
- The agent and function services check the same rule themselves, whatever the caller: an agent call on a root its owner does not own, and a function write there, answer `agent.not_found` or `function.not_found`, and nothing is synced into the wrong store.
- Agent schedules and public web chat leave out a root its owner does not own, including one listed by `agentRoots`.

The MCP agent tools take no `project_root` yet: another owner reaches them only through a `defaultProjectRoot`.

An owner's agents use that owner's functions: a session pins, and its tool calls run, the function revisions of the agent's owner (the request's owner, or for a schedule fire or public web chat the agent's owner), not the Host owner's. Agent schedules and public web chat serve a list of agent roots, each an owner and a project root. By default that is the Host owner's default agent root (the Host's `cwd`, or `$STAGEFLOW_HOME/workspace` when `cwd` is not writable), then every owner's registered projects (`RunStore.listRegisteredProjectsAllOwners`), each owner and directory once. Pass `agentRoots` to `createHost` to give your own list instead.

- **Schedules.** Each agent root gets its own reconcile timer (`trigger.reconcile:agent_schedule:<root>`) and agent timers (`agent.schedule:<root>:<agentId>`), in that owner's scope in `stores.timers`. A fire opens a `source: "schedule"` session in the agent's owner and root. One more timer in the Host owner's scope (`trigger.reconcile:agent_schedule_roots`) reads the list again once per tick (`STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS`, default 30 s), even when no root is served yet, so a root listed after start is picked up within a tick, a root whose timers could not be set is tried again, and the timers of a root no longer listed are cancelled. A failed read keeps the roots already served.
- **Public web chat.** `/api/public/chat/<slug>` stays unauthenticated: the Host does not call `resolveOwner` for it. The slug is looked up across every agent root, and the request (the turn, session reads, artifacts, rate limits and the stored session) runs in the owner scope and root of the agent the slug names, never an owner from the request. Lookups go through a slug index of every root, rebuilt at most once a second (and after this Host saves an agent definition), so a burst of requests or of unknown slugs reads the roots once. When the root list itself cannot be read, the last index is served; with none yet, public chat answers `500 web_chat.failed` and the list is read again a second later.
- **Web chat links are claimed across the Host**. A link belongs to the first agent that claims it, in any owner's root, and the claim is stored in `stores.agents` (`claimWebChatSlug`). Creating or saving an agent with a link another agent holds is refused with `422 agent.invalid` and the issue `{ path: "web_chat.slug", code: "web_chat.slug_taken" }`, which never says who holds it. An agent file that names such a link is kept: the agent shows the issue and keeps its current revision, its link is not served, and the rest of the root syncs. An agent keeps its claim while it is switched off or archived; rotating its link (`slug: ""`) or saving another one gives the old one up. The SQLite store claims every existing link when it migrates, for the agent that carried it first. A link no agent has claimed yet (an injected store from before) is claimed by the public chat index when one agent alone carries it; one carried by agents in two roots answers `404 web_chat.unavailable` until one of them is saved. When an agent root cannot be read, its links from the last good read are kept, and a root never read yet blocks the unclaimed links of every other owner until it is read; a claimed link is served whatever an unread root holds.
- **Authenticated web chat** (`web_chat.access: authenticated`) uses consumer identity, which the Host keeps in the Host owner's scope. An agent of another owner with authenticated web chat answers `503 identity.setup_required`.

A plain local Host with no other registered project serves exactly its default root, as before.

## Several owners

One Host can run work for several owners at once. Give `createHost` a `resolveOwner` function; it returns the owner (`ownerScope(id)` from `stageflow/kernel`) or `undefined`:

```ts
import { createHost, type OwnerResolver } from "stageflow/host";
import { ownerScope } from "stageflow/kernel";

const resolveOwner: OwnerResolver = async ({ surface, request, triggerId }) => {
  if (surface === "system") return ownerScope("platform");
  if (surface === "trigger") return ownerOfTrigger(triggerId);
  const tenant = await tenantFor(request);
  return tenant === undefined ? undefined : ownerScope(tenant.id);
};

const host = await createHost({ stores, resolveOwner });
```

The Host calls it:

- for every API and `/mcp` request, with `surface` (`rest` or `mcp`), the control token's `callerId` and the `request`. Returning `undefined` refuses the request with `401 owner_required`. Public web chat (`/api/public/chat/`) is the exception: it is unauthenticated and runs as the owner of the agent its slug names ([Agents of several owners](#agents-of-several-owners)), so a resolver cannot gate it;
- for a trigger fire whose source names no owner, with `surface: "trigger"` and the `triggerId`. The Host's own schedule, GitHub poll and email sources name the owner of the trigger's root, so they do not call it ([Triggers of several owners](#triggers-of-several-owners));
- once at start, with `surface: "system"`, for Host-level work no request starts (startup recovery, retention sweeps, the Host's own timers). The Host does not start if this returns `undefined`.

A run keeps the owner that started it, and the scheduler, the next engine, timers and stage attempts read it from the run. An owner sees only their own runs: run lists, waiting gates, run stats and the overview leave out other owners' runs, and every API route under `/api/runs/<id>` and every MCP tool that takes a run id answers "not found" for another owner's run, as if it did not exist. Published artifacts and evals are kept per owner in their stores, and so are function revisions, pins and invocation history, and agent definitions, revisions and sessions. Agent and function files belong to the owner of their root ([Agents of several owners](#agents-of-several-owners)).

Every owner shares the pipeline catalog the Host serves, Host-wide settings and retention (`gc`). Triggers fire for the owner of their root ([Triggers of several owners](#triggers-of-several-owners)).

Memories are kept per owner: the local owner's under `$STAGEFLOW_HOME/memories/<id>`, any other owner's under `$STAGEFLOW_HOME/memories/.owners/<owner id>/<id>`. An owner lists, reads, writes and attaches (from a pipeline or an agent) only its own; two owners may each have a memory with the same id. On an embedded Host whose Host owner is not the local owner, memories made before they were kept per owner stay with the local owner. Saved browser logins (`/api/browser/profiles`) are the request owner's, the same scope that owner's stages use. A Host that must not offer browser sessions sets `STAGEFLOW_DISABLED_CAPABILITIES=browser_sessions` ([Host capabilities](host-capabilities.md)).

Credentials are not shared. Model access, channel connections, trigger secrets, console MCP servers and the Cursor key are read as the owner of the run or request. The local model access serves the local owner only (`MODEL_ACCESS_OWNER_UNSUPPORTED`): for another owner's runs to call a model, give the Host a `modelAccess` that serves that owner. Without `secrets`, the local secret store keeps the local owner's channel and identity secrets in `$STAGEFLOW_CREDENTIAL_HOME`, and every other owner's in `$STAGEFLOW_CREDENTIAL_HOME/owners/<digest of the owner id>/`; it refuses console MCP secrets and the Cursor key for any other owner (`SECRET_OWNER_UNSUPPORTED`). Console MCP servers are kept per owner ([MCP servers of several owners](#mcp-servers-of-several-owners)). Channels are kept per owner ([Channels of several owners](#channels-of-several-owners)).

### Who is asking

Since 0.73.76 `resolveOwner` may also say which person a request is, and what they may do:

```ts
const resolveOwner: OwnerResolver = async ({ surface, request }) => {
  if (surface === "system" || surface === "trigger") return ownerScope("shared");
  const session = await sessionFor(request);
  if (session === undefined) return undefined;
  return {
    owner: ownerScope(session.teamId),
    actor: { id: session.userId, name: session.userName, scope: session.role === "viewer" ? "read" : "drive" },
  };
};
```

- The scopes are `read`, `drive` and `manage` ([what each allows](mcp.md#scopes)). The request gets the lower of the control token's scope and the actor's: an actor only narrows. A plain owner keeps the token's scope.
- An actor without an `id`, or with any other `scope`, refuses the request (`401 owner_required`).
- To give a person read-only MCP access, send their requests with the control token and answer an actor with `scope: "read"`. The read token itself cannot open `/mcp`.
- The server enforces it on every API route and MCP tool: `403 insufficient_scope`, naming the scope needed. `GET /api/host-info` answers `access: { scope, actor? }`, and the console hides or disables what the person cannot do. Hiding is cosmetic.
- The person's `id` is `actor_id` in the audit record. Operator chat (the Guide) and project agents call Stageflow tools with the person's scope. Live view input needs `drive`; answer the actor on those requests too, which carry the view's cookie and no bearer token.
- Triggers, schedules, channel messages and resumed runs have no actor and are not limited by one. So writing or approving an agent that holds `manage` tools needs `manage` ([MCP: Scopes](mcp.md#scopes)). An actor answered on the `trigger`, `schedule` or `system` surface is ignored. On the `a2a` surface a `read` actor may read tasks and not send.
- Scopes come on top of what already holds each owner to its own runs, files, secrets and Host-owner-only routes. They widen nothing.

### Host profile

Since 0.73.93, `hostProfile` tells the console what an owner's workspace is called and where its pages are. It is called with the request's owner on each `GET /api/host-info`, which reports the answer as `profile`.

```ts
const host = await createHost({
  stores,
  resolveOwner,
  hostProfile: (owner) => ({
    workspaceName: "Acme research",
    mcpUrl: `https://stageflow.example.com/w/${owner.id}/mcp`,
    links: {
      help: "https://example.com/help",
      signOut: "https://example.com/sign-out",
    },
  }),
});
```

Every field is optional, and there are no others: no other console text can be changed.

| Field | In the console |
|---|---|
| `workspaceName` | The name at the top of the left rail and in the command palette |
| `mcpUrl` | The MCP address in **Settings → MCP server**, where a user connects their tools; chosen toolsets are added as `?toolsets=`. It replaces `STAGEFLOW_PUBLIC_URL` there |
| `links.help`, `people`, `usage`, `apiKeys`, `signIn`, `signOut` | One item each in the **Help and account** menu, labelled Help, People, Usage, API keys, Sign in and Sign out. A link left out has no item, and with none there is no menu. Help opens in a new tab |

`mcpUrl` and every link must be an absolute `https` URL with no user name or password in it. The Host checks them: any other value is left out and a warning naming the field is logged. A `hostProfile` that throws gives an empty profile, and the rest of `host-info` is still served. `mcpUrl` does not change where the Host listens or `host.mcpUrl`, and the Host does not route it: serve it yourself.

#### Signed out

Since 0.73.98, a Host where people sign in elsewhere can have the console say so. When both of these hold, a request refused with `401` shows **You're signed out** with one **Sign in** button, in place of the control-token prompt:

- the Host is managed (`STAGEFLOW_PLATFORM_URL` is set, so `host-info` reports `managed: true`);
- the profile gives `links.signIn`.

Otherwise the console asks for the control token, as a local Host does. A `401` with the code `repository_auth_failed` is about a repository's git credentials, not the person: it shows neither, and the error stays where the request was made.

**Sign in** opens `links.signIn` in the same tab with a `return_to` query parameter: the full address of the console page the person was on, on the console's own origin (the part after `#` is included). Send them back there once they are signed in. Your sign-in page receives `return_to` from the browser, so anyone can write one: redirect only when its origin is your console's, or the page is an open redirect.

The console reads the link from `GET /api/host-info` while the person is signed in and keeps it for that browser tab, so a reload after the session ends still shows the screen. A tab that has never had an answer from `host-info` shows the token prompt, so send a signed-out visitor to your sign-in page before serving the console.

Work the Workshop had already autosaved is there after signing in; edits made after the session ended are not saved. Editors that warn about unsaved changes still warn before leaving.

With `hostProfile` set, even when it returns nothing, the console also follows the caller's [scope](#who-is-asking) on these screens:

- Below `drive`, Guide is left out of the rail and the command palette, and its page says the scope it needs.
- Below `drive`, the MCP server section shows no address or config. On a Host that is not managed (`STAGEFLOW_PLATFORM_URL` unset) it keeps the control token field, so a token can still be replaced; on a managed Host the section is gone.
- Notifications, a setting of the browser, can be changed by every scope.

As with every scope rule in the console, this only hides: the Host checks each request itself.

### Secrets of several owners

Since 0.73.74 only the Host owner's work (the owner `resolveOwner` returns for `surface: "system"`) uses the Host's secrets: the Host process environment, the `STAGEFLOW_STAGE_ENV_ALLOW` and `STAGEFLOW_STAGE_ENV_PASSTHROUGH` names, and the Host's secret files. This covers stages, agents and their sessions, functions, channels and triggers, however the work starts, including calls to `host.manager` outside a request.

Another owner gets only what the secret source holds for that owner:

- A stage's `secrets:` can name only the owner's console secrets (the `mcp` namespace), which fill its MCP servers and are never put in the stage environment. Any other name is `stage.unknown_secret`. The built-in secret files keep console secrets for the local owner only, so pass `secrets` to give other owners their own.
- Stages and agent shells get the fixed stage allowlist (`PATH`, locale, proxy and certificate settings, and the like) and no other Host variable. An agent shell's `HOME` is a folder of the owner's own under `$STAGEFLOW_HOME/owners`.
- Function `env` bindings are missing, so a required one fails with `missing_binding`.
- `env:` references in channel connections and plain `secretRef` names in triggers resolve to nothing. Use `store:` references.
- A Cursor model's stage worker gets the key the secret source holds for the owner (the `cursor` namespace), never the Host's `CURSOR_API_KEY` or `CURSOR_API_KEY_FILE`. The built-in file keeps that key for the local owner only, and a Host with injected stores, `secrets` or `modelAccess` has no stage worker ([The stage worker](#the-stage-worker)).
- Every git command run for the owner gets the fixed stage allowlist in place of the Host's environment, and no Host `HOME`, token, askpass, credential helper or git configuration. Filters and hooks that the Host's git configuration names do not run, and repository-bound runs, skill installs and issue imports reach public repositories only.

Model calls the Host process makes itself (agent turns, and stages that run in the Host) use the Host's model access for every owner. A `cursor/...` agent or Workshop session takes the key the secret source holds for the owner, never the Host's `CURSOR_API_KEY` or `CURSOR_API_KEY_FILE`. A Host with one owner sees no change.

**A stage's shell is not a sandbox.** These rules decide what Stageflow hands to an owner's work, not what a process can reach. `read` and `bash` run as the Host's operating system user, so they can read the Host process's environment (on Linux, through `/proc`) and any file that user can read, the Host's secret files included. Keep other owners' stages and agents away from them with a container or another operating system boundary.

### Catalog of several owners

Pipelines, tasks, triggers, evals and datasets follow the same ownership ([Agents of several owners](#agents-of-several-owners)), over HTTP, MCP and the Guide and Workshop tools. A Host with one owner sees the catalog as a local Host does. The Host owner does too, with one exception: **a root several owners registered is read-only for the Host owner as well**, so no one writes catalog definitions there through the Host.

For every other owner:

- **A write needs an owned root.** Creating or changing a pipeline, task, trigger, eval, dataset or manifest in a root the owner does not own (another owner's, a root several owners registered, the workspace catalog) is `400 project_root_not_owned`, or `unknown_project_root` when it names no catalog root at all.
- **With no `project_root`, a write goes to the owner's own default root**, never to the workspace. A default root with no `stageflow.yaml` gets one on the first such write. With no `defaultProjectRoot` it is refused with `400 project_root_required`.
- **With `defaultProjectRoot`, the owner does not see the workspace catalog**: not in lists, in `catalog_roots` or by name. Its default root is created, registered and listed from its first request.
- **Without `defaultProjectRoot`, the owner sees the workspace with `read_only: true`**, so shared pipelines keep running. A root several owners registered is `read_only: true` too.
- **A root's definitions stay inside it.** A `catalog` entry of `stageflow.yaml`, a symbolic link, or a path in an eval or a pipeline draft that leads out of the root is neither read nor written through. The same holds for the root's `agents/` and `functions/` folders.
- **A run works in the owner's folders.** Its project is one the owner sees; with no `project_root`, the one that holds its pipeline file, else the owner's default root or the one root it owns (else `400 project_root_required`). An email trigger whose run is refused this way is marked failed, not retried. Its pipeline and task files are inside that project. A task's `checkout` path is inside a root the owner owns, and a worktree checkout (`checkout: { branch, base }`), which is made beside the project folder, is refused. This confines where a run starts; it is not a sandbox for what its stages do.
- **Workshop builds and autosaves belong to the owner of their project root.** A build or autosave with no project root is the Host owner's.
- **Workshop chat sessions and Guide threads belong to the owner who started them** (since 0.73.90). No other owner, the Host owner included, lists, reads or continues them, and two owners may use the same session id. Sessions and threads written before then are the Host owner's. `/mcp` has no tools for either.
- **The Settings Workshop model is per owner** (since 0.73.90). `POST /api/settings` `workshopModel` from an owner other than the Host owner changes only their own; until they save one they get the Host's. A `model` in the Host's `stageflow.yaml` still comes first. The slot count and credential source are Host-wide.
- **The Host owner's folders are not another owner's.** Another owner can no longer use a root inside the Host's own project folder (the Host owner's default agent root) or inside the workspace catalog, nor one that holds either: it is not listed for them and they cannot write it. The one exception inside those folders is the default root the Host names for that owner, and what is below it.
- **Roots are compared as the filesystem spells them**, so a link, or another letter case on a case-insensitive filesystem, names the same root.

The Host decides which owner registers which root: an owner sees and runs what is in every root it registered. `defaultProjectRoot` is waited for up to two seconds. An owner it fails or times out for gets no default root and does not see the workspace catalog until it answers.

### MCP servers of several owners

Since 0.73.73 each owner has its own console MCP servers: in the console, over `/mcp`, for agents and in stages. The local owner keeps `$STAGEFLOW_HOME/mcp/.mcp.json`. Every other owner, a Host owner that is not the local owner included, starts with none and never sees or runs another's.

- Saving a literal token needs a `secrets` source that keeps console MCP secrets for that owner; the secret files keep them for the local owner only.
- Only the Host owner may save, import, probe or run a server that starts a command on the Host or reads its environment: a `command` entry, a `requestHeadersCommand`, a value that starts with `!`, or `$env:` / `{env:}` in a URL or header. This covers console servers and project `.mcp.json` entries (`403 host_owner_only`; a stage fails with `capability_disabled`). Every other owner uses URL servers: `url`, `headers` and, in a project `.mcp.json`, the tool filters. A token goes in a header. A save or import that names `env`, `bearerTokenEnv`, `bearer_token_env_var` or `env_http_headers` is refused (`403 host_owner_only`), and one that names `bearerToken`, `bearerTokenStore`, `auth` or `oauth` is refused with `400 unsupported_auth` (`false` is accepted, and with `stores.mcpGrants` so is an `oauth` of `clientId`, `clientSecret` and `scope`: [MCP sign-ins](#mcp-sign-ins)); a run ignores the other settings in a project `.mcp.json`.
- A `${NAME}` placeholder in such an owner's server is filled from that owner's console secrets only (a stage still declares the name in `secrets:`), never from `STAGEFLOW_MCP_ENV_ALLOW`, the Host's environment or a stage's environment. `${NAME:-default}` takes its default when the owner has no such secret. The one exception is `${STAGEFLOW_STAGE_ARTIFACTS_DIR}`.
- MCP sign-ins (OAuth) are the local owner's unless you pass `stores.mcpGrants`: every other owner gets `403 local_owner_only` and `not_authenticated`, and its servers connect with the headers they declare and no stored sign-in. A server that needs no sign-in (open, or keyed by a header) runs as it does for the local owner; one that needs a sign-in fails to connect. With `stores.mcpGrants` each owner signs in to its own servers ([MCP sign-ins](#mcp-sign-ins)).
- Each owner's cached tool list is its own, also when two owners use the same server name.

### Email of several owners

Since 0.73.73 email accounts are the Host owner's: the accounts of the Host's project, their triggers, dispatches, events and submissions. Every `/api/email/` route answers any other owner `403 host_owner_only`, and a stage of another owner that names an email account fails with `EMAIL_UNAUTHORIZED`. A Host with one owner sees no change.

### Channels of several owners

Channel connections (Slack, Telegram, AgentMail, …) belong to one owner each.

- **Connections.** The local owner keeps today's `connections.yaml` (the project's, `STAGEFLOW_CONNECTIONS_FILE`, or `$STAGEFLOW_HOME/connections.yaml`) and may point secrets at the Host's environment (`env:NAME`). Every other owner has one file for all its projects, `$STAGEFLOW_HOME/owners/<digest of the owner id>/connections.yaml`, and its secrets in its own credential files. No project file or environment variable stands in for it, and an `env:` reference in it never resolves, so an owner can never send with another owner's connections or the Host's own tokens. `/api/connections` lists, creates, changes and checks the request owner's connections; two owners may each have a connection with the same id. On an embedded Host whose Host owner is not the local owner, the Host owner has such a file too.
- **Stages.** A stage with `channels:` sends with the connections of its run's owner. Validation and preflight read the same.
- **Agents.** Each owner's agents answer on that owner's connections, over the roots it owns. Webhooks for the Host owner's connections stay at `POST /api/agent-inbound/<connection id>`; another owner's are at `POST /api/agent-inbound/<key>/<connection id>`, where `<key>` is a digest of the owner id (`GET /api/agents/<id>/channel` returns it as `inboundPath`). These routes authenticate by the provider's signature against the connection's inbound secret and do not call `resolveOwner`: the URL names the owner. Listeners held open (AgentMail, iMessage) and reply delivery (retries, resend, mark delivered) run per owner too.
- **Identity.** Authenticated channel agents (`channel.access: authenticated`) use the consumer identity of their owner ([Consumer identity and A2A of several owners](#consumer-identity-and-a2a-of-several-owners)).

A plain local Host has one owner: its connections file, `env:` references and webhook URLs are as before.

### Consumer identity and A2A of several owners

- **Consumer identity.** Host-managed consumer identity is kept per owner. Each owner switches it on, picks its engine and sets its order API through `/api/identity/setup`, which acts for the request's owner; `/api/identity/` serves that owner's identity. The Host owner's settings and database stay under `$STAGEFLOW_HOME/identity/`; another owner's are under `$STAGEFLOW_HOME/owners/<digest of the owner id>/identity/`, with its order API credential and signing key in its own identity secrets. An owner's authenticated web chat (`web_chat.access: authenticated`) and authenticated channel agents use that owner's identity, so they no longer answer `503 identity.setup_required` for every owner but the Host owner. A `consumerAuthorization` given to the Host in place of managed identity serves the Host owner only.
- **A2A.** Each owner has its own A2A endpoint. The Host owner's is the Host's own, as before (`/.well-known/agent-card.json`, `/a2a`, from `a2a.yaml`). Another owner's configuration is `$STAGEFLOW_HOME/owners/<digest>/a2a.yaml`, its callers' token digests are in its own secrets, and it is served at `/a2a-owners/<digest>/`: agent card at `/a2a-owners/<digest>/.well-known/agent-card.json`, JSON-RPC at `/a2a-owners/<digest>/a2a`, and contracts and artifacts below it. `/api/a2a/*` manages the request owner's endpoint (its `agentCardUrl` gives the address). A call to another owner's endpoint runs as that owner and does not call `resolveOwner`; a caller token there can only be a stored one (`token_store`), never an environment variable. An owner's endpoint is served once it owns a root ([Agents of several owners](#agents-of-several-owners)). Its agents in registered project roots, not only its default root, now answer on its connections, as agent schedules already did.

### Triggers of several owners

A trigger belongs to the owner of the project root its file is in, the same owner its root's agents and functions belong to ([Agents of several owners](#agents-of-several-owners)): the Host owner for its default root and the workspace catalog, the one owner that registered any other root, and nobody for a root several owners registered (a shared catalog).

- **Schedule, GitHub poll and email triggers.** The Host runs one source of each kind per owner that owns a root, reading only the roots that owner owns. Its timers (`trigger.reconcile:schedule`, `trigger.schedule:<trigger>`, `trigger.reconcile:github_poll`, `trigger.github_poll:<trigger>`) and trigger state are in that owner's scope in `stores.timers` and `stores.run`, and a fire starts a run as that owner. Every reconcile tick (`STAGEFLOW_TRIGGER_TICK_INTERVAL_MS`, default 30 s) reads the owner list again, so an owner that registers its first root after start gets its sources within a tick.
- **Webhooks.** `POST /api/triggers/<id>/webhook` fires as the owner of the trigger's root, whoever `resolveOwner` says sent the request, and checks the signature against that owner's secret. With `?project_root=` the trigger is looked up among that root owner's roots; without it, among the request owner's.
- **Shared catalogs.** A trigger in a shared catalog root is nobody's: no source fires it and a webhook into it answers `404`. Each owner may still fire it by hand (`POST /api/triggers/<id>/fire`), as itself.
- **Secrets.** A trigger secret set through `POST /api/triggers` or `PUT /api/triggers/<id>` is kept in the request owner's scope, so two owners' triggers with the same id keep two secrets. GitHub poll and email sources read the secrets of their owner.

A plain local Host has one owner, so it runs one source of each kind, as before.

How a platform authenticates a tenant and maps it to an owner is the resolver's job. The eval engine's callbacks skip the resolver: they carry their eval run's token, which names the owner.

## What still uses disk

When every store is injected, the Host opens no SQLite database and writes nothing under `rootDir`. Without `stores.config`, connections, A2A configuration, console MCP servers and email accounts are files ([Host configuration](#host-configuration)). Some things still live outside the stores:

- Run workspaces, where stages read and write files: the run store's `getWorkspaceDir`.
- Host configuration, the control token, telemetry consent and the data directory lock under `$STAGEFLOW_HOME`, and provider credentials under `$STAGEFLOW_CREDENTIAL_HOME` unless you pass `modelAccess`. With an injected `stores.run` the Host takes no data directory lock, so you must not start two Hosts on the same stores.
- Browser sessions and profile locks, which are shared by every Host on the machine. A Host with an injected `stores.run` does not reclaim profile locks or close leftover browser sessions at start: it cannot see another Host's runs, so it would take a local Host's live session for an orphan. Only a Host on the local run store does that cleanup.
- Channel and email send records and mailbox progress, in each project's `.stageflow/`, unless you pass `stores.sends` and `stores.mailboxes` ([Sends and mailbox progress](#sends-and-mailbox-progress)).
- Email trigger rules, which are kept in memory when `stores.run` is not SQLite, so they do not survive a restart.
- Agents' Pi session files under `$STAGEFLOW_HOME/agents/pi-sessions`, only on a Host without `stores.agents`: they are a transcript, and a session is always rebuilt from the agent store's messages, so a Host with an injected agent store writes none. With `modelAccess`, agents need no `auth.json`; without it, an agent whose model provider Stageflow does not know needs a usable `auth.json` under `$STAGEFLOW_CREDENTIAL_HOME`.
- Consumer identity keeps its settings and database under `$STAGEFLOW_HOME/identity`, and another owner's under `$STAGEFLOW_HOME/owners/<digest>/identity`, unless you pass `stores.identity`. Its order API credential and signing key are in the Host's secret files unless you pass `secrets`.
- Secrets: `channel-secrets.json`, `identity-secrets.json` and `agent/cursor-api-key` under `$STAGEFLOW_CREDENTIAL_HOME` (another owner's under its `owners/<digest>/`) and `$STAGEFLOW_HOME/secrets/mcp-secrets.json`, unless you pass `secrets` ([Secrets](#secrets)). MCP sign-ins and their key stay on disk unless you pass `stores.mcpGrants` ([MCP sign-ins](#mcp-sign-ins)).
- Console MCP servers, A2A configuration, channel connections and email accounts, unless you pass `stores.config` ([Host configuration](#host-configuration)). Another owner's are under `$STAGEFLOW_HOME/owners/<digest>/`.
- Workshop chats, builds and autosaves, Guide threads and other owners' Workshop model, under `$STAGEFLOW_HOME`, unless you pass `stores.drafts`. The Host-wide `settings.json` stays on disk either way.
- Memories, under `$STAGEFLOW_HOME/memories`, per owner ([Several owners](#several-owners)), unless you pass `stores.memories`.
- Pipelines, tasks, triggers, evals and datasets, in their project roots, unless their options keep them in `stores.catalog` ([Where catalog definitions live](#where-catalog-definitions-live)).

The artifact search index needs the SQLite connection and is off when `stores.run` is not SQLite. Project agents need `stores.agents` in that case ([Project agents](#project-agents)). Artifacts, functions and A2A work on any run store: artifact rows live in `stores.artifacts` with their content in `blobs`; function definitions, revisions, pins and invocation history live in `stores.run.functions`, and A2A tasks, contexts, message tombstones and artifact rows in `stores.run.a2a`, with A2A artifact content in `blobs`.

## Limits

- Hosts in one process share where artifact content lives. A `createHost` whose `blobs` differs from a running Host's, including one that leaves `blobs` out while another passed one, throws `CreateHostError` until the other Host is closed. Hosts given the same `BlobStore` run side by side.
- Hosts in one process share where Host configuration lives (`stores.config`), under the same rule.
- Hosts in one process share where MCP sign-ins live (`stores.mcpGrants`), under the same rule.
- Hosts in one process share where send records and mailbox progress live (`stores.sends`, `stores.mailboxes`), under the same rule.
- Hosts in one process share where secrets live, under the same rule: a `createHost` whose `secrets` differs from a running Host's throws `CreateHostError`.
- A Host on injected stores, blobs, `secrets` or `modelAccess` turns off Claude and Cursor stages for every Host in the process. See [The stage worker](#the-stage-worker).
- `createHost` installs the same `SIGTERM` and `SIGINT` handling as `sf ui`, and removes it on `close()`.
