import { Clock, Effect } from "effect";
import { Octokit } from "octokit";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import {
  triggerStoreId,
  type CatalogTriggerMatch,
} from "../config/triggerCatalog.js";
import type { SecretReader } from "../channels/secretStore.js";
import { resolveTriggerSecret } from "../config/triggerSecret.js";
import type { RunStore } from "../runstore/port.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { TimerRecord, TimerStore } from "../timers/timerStore.js";
import { TimerStoreService } from "../timers/timerStoreEffect.js";
import type { TaskFile } from "../types/task.js";
import type { TriggerFile } from "../types/trigger.js";
import { matchesEventFilter } from "./triggerEventMatch.js";
import { ownedTriggerMatches, type OwnsTriggerRoot, type TriggerFireEvent, type TriggerSourcePort } from "./triggerPort.js";

export const DEFAULT_GITHUB_POLL_INTERVAL_MS = 60_000;
/** A hung GitHub request must not hold the timer driver's fiber. */
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_GITHUB_TOKEN_SECRET = "GITHUB_TOKEN";

const GITHUB_REPO_RE = /^[^\s/]+\/[^\s/]+$/;

/** Parse `STAGEFLOW_GITHUB_POLL_INTERVAL_MS`; default 60s; `0` disables. */
export function githubPollIntervalMsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STAGEFLOW_GITHUB_POLL_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_GITHUB_POLL_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_GITHUB_POLL_INTERVAL_MS;
  return parsed;
}

export type GithubPullItem = {
  number: number;
  title: string;
  html_url: string;
  state: string;
  merged_at: string | null;
  created_at: string;
  updated_at: string;
  user: { login: string } | null;
  head_sha?: string | null;
};

export type GithubPollResponse = {
  status: number;
  etag?: string;
  items: GithubPullItem[];
};

/**
 * Narrow, test-friendly seam over "list PR activity for a repo, conditionally
 * on an ETag". The default implementation adapts `octokit.rest.pulls.list`;
 * tests inject a fake so no real GitHub calls happen.
 */
export type GithubPollClient = {
  listPulls(params: {
    owner: string;
    repo: string;
    etag?: string;
  }): Promise<GithubPollResponse>;
};

export function defaultCreateGithubClient(token: string): GithubPollClient {
  const octokit = new Octokit({ auth: token });
  return {
    async listPulls({ owner, repo, etag }) {
      let response;
      try {
        response = await octokit.rest.pulls.list({
          owner,
          repo,
          state: "all",
          sort: "updated",
          direction: "desc",
          per_page: 30,
          request: { signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS) },
          ...(etag !== undefined ? { headers: { "If-None-Match": etag } } : {}),
        });
      } catch (err) {
        if (err !== null && typeof err === "object" && "status" in err && err.status === 304) {
          return { status: 304, items: [] };
        }
        throw err;
      }
      const responseEtag = response.headers.etag;
      return {
        status: response.status,
        ...(typeof responseEtag === "string" ? { etag: responseEtag } : {}),
        items: response.data.map((pr) => ({
          number: pr.number,
          title: pr.title,
          html_url: pr.html_url,
          state: pr.state,
          merged_at: pr.merged_at,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
          user: pr.user ? { login: pr.user.login } : null,
          head_sha: pr.head?.sha ?? null,
        })),
      };
    },
  };
}

export type NormalizedGithubEvent = {
  action: "opened" | "synchronize" | "updated" | "merged" | "closed";
  number: number;
  title: string;
  url: string;
  author: string;
  repo: string;
  updatedAt: string;
  headSha?: string;
};

const HEADS_LIMIT = 200;

type PollCursor = { updatedAt: string; number: number };

function isCreatedAfterCursor(item: GithubPullItem, cursor: PollCursor): boolean {
  const createdMs = new Date(item.created_at).getTime();
  const cursorMs = new Date(cursor.updatedAt).getTime();
  if (createdMs !== cursorMs) return createdMs > cursorMs;
  return item.number > cursor.number;
}

/**
 * Classify a PR list delta into a normalized GitHub action.
 *
 * `opened` is reserved for brand-new PRs: equal created/updated timestamps, or
 * first sight of a number whose `created_at` is after the poll cursor. A missing
 * prior head SHA alone is not enough — that also happens on upgrade (no `heads`
 * row yet), eviction, or a cold PR falling into the poll window.
 */
export function deriveGithubAction(
  item: GithubPullItem,
  previousHeadSha: string | undefined,
  cursor: PollCursor | null = null,
): NormalizedGithubEvent["action"] {
  if (item.merged_at) return "merged";
  if (item.state === "closed") return "closed";
  if (item.created_at === item.updated_at) return "opened";
  if (previousHeadSha === undefined) {
    if (cursor !== null && isCreatedAfterCursor(item, cursor)) return "opened";
    return "updated";
  }
  const currentSha = item.head_sha ?? null;
  if (
    previousHeadSha !== "" &&
    currentSha !== null &&
    currentSha !== previousHeadSha
  ) {
    return "synchronize";
  }
  return "updated";
}

function normalizeGithubItem(
  item: GithubPullItem,
  repo: string,
  previousHeadSha: string | undefined,
  cursor: PollCursor | null,
): NormalizedGithubEvent {
  const headSha = item.head_sha ?? null;
  return {
    action: deriveGithubAction(item, previousHeadSha, cursor),
    number: item.number,
    title: item.title,
    url: item.html_url,
    author: item.user?.login ?? "unknown",
    repo,
    updatedAt: item.updated_at,
    ...(headSha ? { headSha } : {}),
  };
}

function parseHeads(raw: string | null): Record<string, string> {
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function seedHeadsFromItems(items: GithubPullItem[]): Record<string, string> {
  const heads: Record<string, string> = {};
  for (const item of items) {
    const sha = item.head_sha ?? null;
    if (sha) heads[String(item.number)] = sha;
  }
  return heads;
}

function boundHeads(
  heads: Record<string, string>,
  currentItems: GithubPullItem[],
): Record<string, string> {
  if (Object.keys(heads).length <= HEADS_LIMIT) return heads;
  const currentNumbers = new Set(currentItems.map((item) => String(item.number)));
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(heads)) {
    if (currentNumbers.has(key)) next[key] = value;
  }
  return next;
}

function parseCursor(raw: string | null): PollCursor | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PollCursor>;
    if (typeof parsed.updatedAt === "string" && typeof parsed.number === "number") {
      return { updatedAt: parsed.updatedAt, number: parsed.number };
    }
  } catch {
    // Corrupted/foreign value; treat as unset.
  }
  return null;
}

function isNewerThanCursor(item: GithubPullItem, cursor: PollCursor): boolean {
  const itemMs = new Date(item.updated_at).getTime();
  const cursorMs = new Date(cursor.updatedAt).getTime();
  if (itemMs !== cursorMs) return itemMs > cursorMs;
  return item.number > cursor.number;
}

function firstSecretRef(matches: Array<{ definition: TriggerFile }>): string | undefined {
  for (const { definition } of matches) {
    const secretRef = definition.event?.config?.secretRef;
    if (typeof secretRef === "string" && secretRef.length > 0) return secretRef;
  }
  return undefined;
}

function runWithStore<A>(
  store: RunStore,
  effect: Effect.Effect<A, Error, RunStoreService>,
): Promise<A> {
  return runEffect(effect.pipe(Effect.provide(runStoreFromInstance(store))));
}

/** Timer id of the recurring catalog scan for GitHub poll triggers. */
export const GITHUB_POLL_RECONCILE_TIMER_ID = "trigger.reconcile:github_poll";

export function githubPollTimerId(storeId: string): string {
  return `trigger.github_poll:${storeId}`;
}

type PollPayload = { project_root: string; triggerId: string };

export type GithubPollSourceOptions = {
  store: RunStore;
  cwd?: string;
  /** `STAGEFLOW_GITHUB_POLL_INTERVAL_MS`: how often each trigger polls. `0` disables the source. */
  intervalMs?: number;
  /** Where the source keeps its timers. */
  timers: TimerStore;
  owner: OwnerScope;
  /** Leaves out roots that are not this source's owner's: their triggers fire for their own owner, or for nobody. */
  ownsRoot?: OwnsTriggerRoot;
  /** Wake the timer driver after `start` writes the first reconcile timer. */
  poke?: () => void;
  logError?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  secrets?: SecretReader;
  /** Injectable client factory so tests never hit real GitHub. */
  createGithubClient?: (token: string) => GithubPollClient;
};

/**
 * `TriggerSourcePort` adapter for `event`-kind triggers whose `event.source`
 * starts with `github.`, run on durable timers. A recurring `trigger.reconcile`
 * timer keeps one `trigger.github_poll:<storeId>` timer per enabled GitHub
 * trigger. A poll re-scans the catalog, groups triggers by their distinct
 * `event.config.repo`, and diffs the trigger's repo PR list (for every trigger
 * watching it) against a persisted ETag + cursor to find genuinely new activity.
 * Two triggers on one repo poll it twice; the second poll is a cheap 304.
 *
 * The first tick for a never-before-seen repo only seeds the cursor and
 * per-PR head SHAs — it never fires for a repo's pre-existing PR history,
 * mirroring how `ScheduleSource` seeds `next_run_at` without firing on
 * first sight. The same quiet baseline runs when a cursor already exists
 * but `heads` has never been written (upgrade from a pre-heads store).
 */
export class GithubPollSource implements TriggerSourcePort {
  private readonly store: RunStore;
  private readonly cwd: string;
  private readonly intervalMs: number;
  private readonly logError: (message: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly secrets: SecretReader | undefined;
  private readonly createGithubClient: (token: string) => GithubPollClient;
  private readonly timers: TimerStore;
  private readonly owner: OwnerScope;
  private readonly ownsRoot: OwnsTriggerRoot | undefined;
  private readonly poke: () => void;
  private onFire: ((event: TriggerFireEvent) => Promise<void>) | undefined;
  /** Timer ids this process has set, so a trigger that left the catalog gets cancelled. */
  private readonly known = new Set<string>();

  constructor(options: GithubPollSourceOptions) {
    this.store = options.store;
    this.timers = options.timers;
    this.owner = options.owner;
    this.ownsRoot = options.ownsRoot;
    this.poke = options.poke ?? (() => {});
    this.cwd = options.cwd ?? process.cwd();
    this.intervalMs = options.intervalMs ?? DEFAULT_GITHUB_POLL_INTERVAL_MS;
    this.logError =
      options.logError ??
      ((message: string) => {
        console.error(message);
      });
    this.env = options.env ?? process.env;
    this.secrets = options.secrets;
    this.createGithubClient = options.createGithubClient ?? defaultCreateGithubClient;
  }

  async start(onFire: (event: TriggerFireEvent) => Promise<void>): Promise<void> {
    this.onFire = onFire;
    if (this.intervalMs <= 0) {
      await this.cancelAll();
      return;
    }
    await this.timers.set({
      owner: this.owner,
      timerId: GITHUB_POLL_RECONCILE_TIMER_ID,
      kind: "trigger.reconcile",
      dueAt: new Date(await runEffect(Clock.currentTimeMillis)).toISOString(),
      payload: { source: "github_poll" },
    });
    this.poke();
  }

  async stop(): Promise<void> {
    this.onFire = undefined;
    this.known.clear();
  }

  private async cancelAll(): Promise<void> {
    await this.timers.cancel(this.owner, GITHUB_POLL_RECONCILE_TIMER_ID);
    try {
      const matches = await this.catalogMatches();
      for (const [, group] of this.discover(matches)) {
        for (const match of group) {
          await this.timers.cancel(
            this.owner,
            githubPollTimerId(triggerStoreId(match.project_root, match.definition.id)),
          );
        }
      }
    } catch {
      // nothing more to cancel without a readable catalog
    }
  }

  private catalogMatches(): Promise<CatalogTriggerMatch[]> {
    return ownedTriggerMatches({ store: this.store, owner: this.owner, bootCwd: this.cwd, ownsRoot: this.ownsRoot });
  }

  private timerFor(match: CatalogTriggerMatch, dueAtMs: number): TimerRecord {
    const payload: PollPayload = { project_root: match.project_root, triggerId: match.definition.id };
    return {
      owner: this.owner,
      timerId: githubPollTimerId(triggerStoreId(match.project_root, match.definition.id)),
      kind: "trigger.github_poll",
      dueAt: new Date(dueAtMs).toISOString(),
      payload,
    };
  }

  /**
   * `trigger.reconcile` handler for the GitHub source: re-arm itself, record each
   * trigger, give a trigger new to this process a poll timer due now, and cancel
   * timers for triggers that were removed or disabled.
   */
  reconcile(): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      if (source.onFire === undefined || source.intervalMs <= 0) return;
      const timers = yield* TimerStoreService;
      const runStore = yield* RunStoreService;
      const now = yield* Clock.currentTimeMillis;
      yield* timers.set({
        owner: source.owner,
        timerId: GITHUB_POLL_RECONCILE_TIMER_ID,
        kind: "trigger.reconcile",
        dueAt: new Date(now + source.intervalMs).toISOString(),
        payload: { source: "github_poll" },
      });
      const catalogTriggers = yield* Effect.tryPromise(() =>
        source.catalogMatches(),
      );
      const wanted = new Set<string>();
      for (const [, group] of source.discover(catalogTriggers)) {
        for (const match of group) {
          const storeId = triggerStoreId(match.project_root, match.definition.id);
          yield* runStore.upsertTrigger(source.owner, { id: storeId, definitionRef: match.definition_ref, enabled: true });
          const timerId = githubPollTimerId(storeId);
          wanted.add(timerId);
          // A timer this process already armed is left alone: `set` would move its due time.
          if (!source.known.has(timerId)) yield* timers.set(source.timerFor(match, now));
        }
      }
      for (const timerId of source.known) {
        if (!wanted.has(timerId)) yield* timers.cancel(source.owner, timerId);
      }
      source.known.clear();
      for (const timerId of wanted) source.known.add(timerId);
    });
  }

  /**
   * `trigger.github_poll` handler: re-arm for the next interval, then poll the
   * trigger's repo (ETag, cursor and quiet baseline as before). A trigger that
   * left the catalog, or a stopped source, is not re-armed.
   */
  poll(timer: TimerRecord): Effect.Effect<void, unknown, TimerStoreService | RunStoreService> {
    const source = this;
    return Effect.gen(function* () {
      const onFire = source.onFire;
      if (onFire === undefined || source.intervalMs <= 0) return;
      const payload = timer.payload as PollPayload;
      const catalogTriggers = yield* Effect.tryPromise(() =>
        source.catalogMatches(),
      ).pipe(Effect.catch(() => Effect.succeed([] as CatalogTriggerMatch[])));
      let found: { repo: string; matches: CatalogTriggerMatch[] } | undefined;
      for (const [repo, matches] of source.discover(catalogTriggers)) {
        if (matches.some((m) => m.project_root === payload.project_root && m.definition.id === payload.triggerId)) {
          found = { repo, matches };
          break;
        }
      }
      if (found === undefined) {
        source.known.delete(timer.timerId);
        return;
      }
      const timers = yield* TimerStoreService;
      const match = found.matches.find(
        (m) => m.project_root === payload.project_root && m.definition.id === payload.triggerId,
      )!;
      const now = yield* Clock.currentTimeMillis;
      yield* timers.set(source.timerFor(match, now + source.intervalMs));
      yield* Effect.tryPromise(() => source.pollRepo(found.repo, found.matches, onFire));
    });
  }

  /**
   * One discovery + poll + fire pass without timers. Public so tests and
   * one-off catch-up can drive it directly.
   */
  async tick(onFire: (event: TriggerFireEvent) => Promise<void>): Promise<void> {
    const catalogTriggers = await this.catalogMatches();
    const groups = this.discover(catalogTriggers);
    const storeOwner = this.owner;

    for (const [repo, matches] of groups) {
      for (const match of matches) {
        await runWithStore(
          this.store,
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            yield* runStore.upsertTrigger(storeOwner, {
              id: triggerStoreId(match.project_root, match.definition.id),
              definitionRef: match.definition_ref,
              enabled: true,
            });
          }),
        );
      }
      await this.pollRepo(repo, matches, onFire);
    }
  }

  private discover(
    catalogTriggers: CatalogTriggerMatch[],
  ): Map<string, CatalogTriggerMatch[]> {
    const groups = new Map<string, CatalogTriggerMatch[]>();
    for (const match of catalogTriggers) {
      const definition = match.definition;
      if (definition.kind !== "event" || !definition.enabled) continue;
      const source = definition.event?.source;
      if (typeof source !== "string" || !source.startsWith("github.")) continue;

      const repo = definition.event?.config?.repo;
      if (typeof repo !== "string" || !GITHUB_REPO_RE.test(repo)) {
        this.logError(
          `github poll: trigger "${definition.id}" has an invalid event.config.repo ` +
            `(expected "owner/repo"); skipping`,
        );
        continue;
      }

      const list = groups.get(repo) ?? [];
      list.push(match);
      groups.set(repo, list);
    }
    return groups;
  }

  private async pollRepo(
    repo: string,
    matches: CatalogTriggerMatch[],
    onFire: (event: TriggerFireEvent) => Promise<void>,
  ): Promise<void> {
    const secretRef = firstSecretRef(matches) ?? DEFAULT_GITHUB_TOKEN_SECRET;
    let token: string | undefined;
    try {
      token = await resolveTriggerSecret(secretRef, { env: this.env, secrets: this.secrets, owner: this.owner });
    } catch (err) {
      this.logError(
        `github poll: failed to read secret "${secretRef}" for repo "${repo}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
    if (token === undefined) {
      this.logError(
        `github poll: secret "${secretRef}" is not set for repo "${repo}"; skipping this tick`,
      );
      return;
    }

    const adapterId = `github:${repo}`;
    const storeOwner = this.owner;
    const etag = await runWithStore(
      this.store,
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        return yield* runStore.getTriggerAdapterState(storeOwner, adapterId, "etag");
      }),
    );
    const cursor = parseCursor(
      await runWithStore(
        this.store,
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          return yield* runStore.getTriggerAdapterState(storeOwner, adapterId, "cursor");
        }),
      ),
    );
    const headsRaw = await runWithStore(
      this.store,
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        return yield* runStore.getTriggerAdapterState(storeOwner, adapterId, "heads");
      }),
    );
    let heads = parseHeads(headsRaw);

    const [owner, repoName] = repo.split("/");
    let response: GithubPollResponse;
    try {
      const client = this.createGithubClient(token);
      response = await client.listPulls({
        owner,
        repo: repoName,
        ...(etag !== null ? { etag } : {}),
      });
    } catch (err) {
      this.logError(
        `github poll: request failed for repo "${repo}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }

    if (response.status === 304) return;

    if (response.etag !== undefined) {
      await runWithStore(
        this.store,
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.setTriggerAdapterState(storeOwner, adapterId, "etag", response.etag!);
        }),
      );
    }

    if (response.items.length === 0) return;

    const newest = response.items[0];

    // First sight, or upgrade from a pre-heads store (cursor present, heads absent):
    // baseline without firing so aged PRs are not misclassified as opened.
    if (cursor === null || headsRaw === null) {
      heads = seedHeadsFromItems(response.items);
      await runWithStore(
        this.store,
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.setTriggerAdapterState(storeOwner, adapterId, "heads", JSON.stringify(heads));
          yield* runStore.setTriggerAdapterState(
            storeOwner,
            adapterId,
            "cursor",
            JSON.stringify({ updatedAt: newest.updated_at, number: newest.number }),
          );
        }),
      );
      return;
    }

    const newItems = response.items.filter((item) => isNewerThanCursor(item, cursor)).reverse();

    for (const item of newItems) {
      const numberKey = String(item.number);
      const previousHeadSha =
        Object.prototype.hasOwnProperty.call(heads, numberKey) ? heads[numberKey] : undefined;
      const summary = normalizeGithubItem(item, repo, previousHeadSha, cursor);
      const nextSha = item.head_sha ?? null;
      if (nextSha) heads[numberKey] = nextSha;
      else if (previousHeadSha !== undefined && previousHeadSha !== "") heads[numberKey] = previousHeadSha;
      for (const match of matches) {
        const { definition } = match;
        if (!matchesEventFilter(definition.event?.match, summary as unknown as Record<string, unknown>)) continue;
        await this.fireSafely(onFire, match, summary);
      }
    }

    heads = boundHeads(heads, response.items);
    await runWithStore(
      this.store,
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.setTriggerAdapterState(storeOwner, adapterId, "heads", JSON.stringify(heads));
        yield* runStore.setTriggerAdapterState(
          storeOwner,
          adapterId,
          "cursor",
          JSON.stringify({ updatedAt: newest.updated_at, number: newest.number }),
        );
      }),
    );
  }

  private async fireSafely(
    onFire: (event: TriggerFireEvent) => Promise<void>,
    match: CatalogTriggerMatch,
    summary: NormalizedGithubEvent,
  ): Promise<void> {
    const definition = match.definition;
    try {
      if (definition.task !== undefined) {
        await onFire({ triggerId: definition.id, project_root: match.project_root, owner: this.owner });
        return;
      }
      const task: TaskFile = {
        id: `${definition.id}-pr-${summary.number}`,
        goal: `Handle PR #${summary.number}: ${summary.title}`,
        input: summary as unknown as Record<string, unknown>,
      };
      await onFire({ triggerId: definition.id, project_root: match.project_root, task, owner: this.owner });
    } catch (err) {
      this.logError(
        `github poll: firing trigger "${definition.id}" failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
