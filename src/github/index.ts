/**
 * The GitHub service — the pipeline's only sanctioned way to talk to GitHub.
 *
 * This file is now the *facade*. The implementation lives in four focused modules, and the split
 * happened because discovery grew from "one search plus fifty serial enrichment calls" into a
 * rate-limit-aware, cursor-driven sweep, and cramming that into the same file as `gh pr create`
 * made both harder to reason about:
 *
 *   - `./gh.ts`        — the process layer. One `spawn("gh", …)`, no shell, prompts disabled,
 *                        tree-kill on timeout, exit code always returned as data.
 *   - `./rate.ts`      — `ghFetch`: `gh api -i` with `X-RateLimit-*` parsing, a DISCRIMINATED
 *                        result (`not_found` vs `rate_limited` vs `auth` vs …) and exponential
 *                        backoff honouring `Retry-After`. `DESIGN.md:124` promised this; until
 *                        now it did not exist anywhere in the tree.
 *   - `./policy.ts`    — the Tier-0 anti-AI-policy regex prescan that replaced a 2,000-character
 *                        CONTRIBUTING excerpt per candidate (69.2% of the paid qualify prompt).
 *   - `./discover.ts`  — star-band sweeping with persisted cursors, a seen-set applied before
 *                        enrichment, and bounded-concurrency enrichment persisted as it goes.
 *
 * What stays here: identity, forks and pull requests — the write path. Its central property is
 * unchanged and non-negotiable: **a non-zero exit is a failure, never a silent null.** Creating a
 * fork or opening a pull request being indistinguishable from success is disqualifying, because
 * submit is the one irreversible action in the entire system.
 *
 * Discovery still costs **zero Claude tokens**. That is the single best structural decision in the
 * codebase and every change in this step preserves it: the model is only ever asked to *judge*
 * concrete facts `gh` already fetched.
 *
 * No token handling lives anywhere in this directory. `gh` uses the operator's own stored
 * credentials; nothing here reads, forwards or logs one.
 */

import { tmpdir } from "node:os";
import { gh, ghApi, ghJson, ghOrThrow, GhError, type GhResult, type GhRunOptions } from "./gh.js";

// --- the process layer ------------------------------------------------------
export {
  gh,
  ghApi,
  ghJson,
  ghOrThrow,
  ghArgvString,
  quoteForDisplay,
  describeFailure,
  GhError,
  DEFAULT_TIMEOUT_MS,
  type GhResult,
  type GhRunOptions,
} from "./gh.js";

// --- rate-limit-aware reads -------------------------------------------------
export {
  ghFetch,
  ghFetchOrThrow,
  GhFetchError,
  apiArgv,
  backoffDelayMs,
  classifyStatus,
  describeRate,
  parseHttpResponse,
  readRateSnapshot,
  retryAfterMs,
  type GhFailureKind,
  type GhFetchFailure,
  type GhFetchOptions,
  type GhFetchResult,
  type GhFetchSuccess,
  type RateSnapshot,
} from "./rate.js";

// --- the Tier-0 AI-policy prescan -------------------------------------------
export {
  scanAiPolicy,
  policyLine,
  splitSentences,
  mentionsAi,
  MAX_QUOTE_CHARS,
  type AiPolicyScan,
} from "./policy.js";

// --- discovery --------------------------------------------------------------
export {
  discoverCandidates,
  sweepCandidates,
  describeSweep,
  buildSearchQuery,
  buildStarBands,
  resolveDiscoveryConfig,
  maxSearchPage,
  mapConcurrent,
  enrichCandidate,
  rejectionFor,
  contentsPathFromApiUrl,
  DEFAULT_BAND_BREAKPOINTS,
  SEARCH_RESULT_CEILING,
  type BandSweep,
  type DiscoveredCandidate,
  type DiscoveryConfig,
  type DiscoveryOptions,
  type Rejection,
  type SearchRepoItem,
  type StarBand,
  type SweepResult,
  type SweepStats,
} from "./discover.js";

// ---------------------------------------------------------------------------
// Identity, forks and pull requests
// ---------------------------------------------------------------------------

/** The account `gh` is authenticated as — the identity a PR will actually be attributed to. */
export interface GhUser {
  login: string;
  name: string | null;
  /** Public profile email; usually null, which is why `noreplyEmail` exists. */
  email: string | null;
  id: number;
  /**
   * `<id>+<login>@users.noreply.github.com` — the address GitHub itself attributes to this
   * account. The correct default author email: it links commits to the account without
   * publishing a real inbox.
   */
  noreplyEmail: string;
}

interface UserResponse {
  login: string;
  name: string | null;
  email: string | null;
  id: number;
}

/**
 * Who `gh` is logged in as. Read-only (`GET /user`), and the source of truth for commit
 * authorship: the operator's ambient global git identity does NOT necessarily match it, and a
 * mismatch produces pull requests whose commits are attributed to a stranger.
 *
 * @throws GhError when gh is missing or not authenticated — both are actionable, and neither may
 *         be silently treated as "no user".
 */
export async function ghUser(opts: GhRunOptions = {}): Promise<GhUser> {
  const u = await ghJson<UserResponse>(["api", "user"], opts);
  return {
    login: u.login,
    name: u.name,
    email: u.email,
    id: u.id,
    noreplyEmail: `${u.id}+${u.login}@users.noreply.github.com`,
  };
}

/** Where a branch can be pushed for a pull request against `baseFullName`. */
export interface ForkTarget {
  /** "owner/name" of the repo we push to — the fork, or the base repo when we own it. */
  forkFullName: string;
  /** HTTPS push URL for `forkFullName`. */
  pushUrl: string;
  /** True when the authenticated account already owns the base repo, so no fork is involved. */
  isOwnRepo: boolean;
  /** True when this call created the fork (as opposed to reusing an existing one). */
  created: boolean;
}

interface RepoResponse {
  full_name: string;
  fork: boolean;
  default_branch: string;
  parent?: { full_name: string } | null;
}

/** HTTPS clone/push URL for an "owner/name". */
export function httpsUrlFor(fullName: string): string {
  return `https://github.com/${fullName}.git`;
}

/** The fork name we would use for `baseFullName` under `login`, whether or not it exists. */
export function predictedForkName(baseFullName: string, login: string): string {
  const name = baseFullName.split("/")[1] ?? baseFullName;
  return `${login}/${name}`;
}

/**
 * Look up an existing push target WITHOUT creating anything. Read-only; returns null when no
 * fork exists yet.
 *
 * This is what the submit stage's dry-run calls, so a rehearsal shows the REAL fork target rather
 * than a guess — and shows nothing at all when the fork would have to be created.
 *
 * @throws Error when a repo of the right name exists but is not a fork of this base. Pushing a
 *         branch into an unrelated repository the operator happens to own is not a recoverable
 *         situation, so it fails rather than falling back.
 */
export async function findFork(
  baseFullName: string,
  o: { signal?: AbortSignal; login?: string } = {},
): Promise<ForkTarget | null> {
  const login = o.login ?? (await ghUser({ signal: o.signal })).login;
  const [baseOwner, baseName] = baseFullName.split("/");
  if (!baseOwner || !baseName) throw new Error(`not an "owner/name": ${baseFullName}`);

  if (baseOwner.toLowerCase() === login.toLowerCase()) {
    return {
      forkFullName: baseFullName,
      pushUrl: httpsUrlFor(baseFullName),
      isOwnRepo: true,
      created: false,
    };
  }

  const candidate = `${login}/${baseName}`;
  const existing = await ghApi<RepoResponse>([`repos/${candidate}`], { signal: o.signal });
  if (!existing) return null;

  const parent = existing.parent?.full_name;
  if (parent && parent.toLowerCase() !== baseFullName.toLowerCase()) {
    throw new Error(
      `${candidate} exists but is a fork of ${parent}, not of ${baseFullName}. ` +
        `Rename or delete it before submitting, or push from a differently-named fork.`,
    );
  }
  if (!existing.fork && !parent) {
    throw new Error(
      `${candidate} exists and is NOT a fork of ${baseFullName}. Refusing to push a branch ` +
        `into an unrelated repository you happen to own.`,
    );
  }
  return {
    forkFullName: existing.full_name,
    pushUrl: httpsUrlFor(existing.full_name),
    isOwnRepo: false,
    created: false,
  };
}

/**
 * Find the fork we should push to, creating it when it does not exist.
 *
 * **Mutating.** Only ever called on the live submit path, after an approval. Fork creation is
 * asynchronous on GitHub's side, so a freshly created fork is polled for until it is readable —
 * pushing to a repository that does not exist yet fails in a confusing way.
 */
export async function ensureFork(
  baseFullName: string,
  o: { signal?: AbortSignal; login?: string; timeoutMs?: number } = {},
): Promise<ForkTarget> {
  const login = o.login ?? (await ghUser({ signal: o.signal })).login;
  const existing = await findFork(baseFullName, { signal: o.signal, login });
  if (existing) return existing;

  const candidate = predictedForkName(baseFullName, login);

  // Mutating. Run from a neutral cwd so gh cannot decide to touch a git repository it found.
  await ghOrThrow(["repo", "fork", baseFullName, "--clone=false", "--remote=false"], {
    cwd: tmpdir(),
    signal: o.signal,
    timeoutMs: o.timeoutMs,
  });

  const deadline = Date.now() + 60_000;
  for (;;) {
    const created = await ghApi<RepoResponse>([`repos/${candidate}`], { signal: o.signal });
    if (created) {
      return {
        forkFullName: created.full_name,
        pushUrl: httpsUrlFor(created.full_name),
        isOwnRepo: false,
        created: true,
      };
    }
    if (Date.now() > deadline) {
      throw new Error(
        `forked ${baseFullName} but ${candidate} was still not readable after 60s. ` +
          `Check https://github.com/${candidate} and re-run submit.`,
      );
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Everything `gh pr create` needs. `headRef` carries the cross-repo `owner:branch` syntax. */
export interface OpenPrInput {
  /** "owner/name" of the UPSTREAM repo the PR is opened against. */
  baseRepo: string;
  baseBranch: string;
  /** `branch` when pushing to the base repo, `owner:branch` when pushing from a fork. */
  headRef: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface OpenPrResult {
  url: string;
  /** Parsed from the URL; null if GitHub ever changes the shape of what it prints. */
  number: number | null;
}

/**
 * The exact argv `openPr` would run, built separately so the dry-run can print the real thing.
 *
 * The body is deliberately NOT in the argv: it goes to stdin via `--body-file -`. Bodies are
 * multi-line markdown of unbounded length, and argv on Windows is a 32,767-character buffer the
 * qualify prompt used to sit at 99.7% of.
 */
export function prCreateArgv(a: OpenPrInput): string[] {
  return [
    "pr",
    "create",
    "--repo",
    a.baseRepo,
    "--base",
    a.baseBranch,
    "--head",
    a.headRef,
    "--title",
    a.title,
    "--body-file",
    "-",
    ...(a.draft ? ["--draft"] : []),
  ];
}

/**
 * Open the pull request. **Irreversible** — the caller is responsible for every gate.
 *
 * `--head owner:branch` is what makes a cross-repo PR work without gh trying to infer a remote
 * from the current directory, and `--repo` pins the upstream explicitly, so the invocation is
 * fully determined by its arguments and cannot pick up state from the operator's shell.
 */
export async function openPr(a: OpenPrInput, opts: GhRunOptions = {}): Promise<OpenPrResult> {
  const args = prCreateArgv(a);
  const out = await ghOrThrow(args, {
    ...opts,
    cwd: opts.cwd ?? tmpdir(),
    stdin: a.body,
  });
  const url =
    out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0] ?? out.split(/\s+/).pop() ?? "";
  if (!url.startsWith("https://")) {
    throw new GhError(`gh pr create returned no PR URL: ${out.slice(0, 200)}`, args, {
      code: 0,
      stdout: out,
      stderr: "",
      timedOut: false,
      spawnFailed: false,
    } satisfies GhResult);
  }
  const num = url.match(/\/pull\/(\d+)/)?.[1];
  return { url, number: num ? Number(num) : null };
}

/** The upstream state of a submitted PR — what the track stage records. */
export interface PrState {
  state: string;
  mergedAt: string | null;
  reviewDecision: string | null;
  url: string;
}

/**
 * Read a pull request's current state. Read-only and zero Claude tokens — this is how submission
 * outcomes are learned without paying a model to look.
 *
 * Returns null when the PR cannot be read (deleted, renamed, or gh not authenticated), because a
 * transient read failure must never be recorded as an outcome.
 */
export async function viewPr(prUrl: string, opts: GhRunOptions = {}): Promise<PrState | null> {
  const result = await gh(["pr", "view", prUrl, "--json", "state,mergedAt,reviewDecision,url"], {
    ...opts,
    cwd: opts.cwd ?? tmpdir(),
  });
  if (result.code !== 0) return null;
  try {
    const j = JSON.parse(result.stdout) as {
      state?: string;
      mergedAt?: string | null;
      reviewDecision?: string | null;
      url?: string;
    };
    return {
      state: j.state ?? "UNKNOWN",
      mergedAt: j.mergedAt ?? null,
      reviewDecision: j.reviewDecision ?? null,
      url: j.url ?? prUrl,
    };
  } catch {
    return null;
  }
}
