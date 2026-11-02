/**
 * Baseline caching — the reason proving "breaks nothing" is affordable.
 *
 * Validating one opportunity honestly means running the target project's suite TWICE: once at the
 * pinned base sha to learn what was already red, and once at the generated head sha. On a repo
 * like rclone that is minutes of CPU per run, and `PLAN.md` allows several opportunities per repo
 * — so the naive implementation pays for the same baseline over and over and the operator's cost
 * constraint kills the feature.
 *
 * The baseline is a pure function of three things and nothing else:
 *
 *     (repo identity, base sha, the exact command set + image)
 *
 * The base sha pins the source, and the command set + image pin how it was executed. Nothing
 * about the opportunity or the generated diff appears in the key, which is precisely why the
 * result is shareable across every opportunity on that repo. Change any phase command and the key
 * changes, because a baseline captured with a different command set is not a baseline for this
 * comparison — silently reusing it would be the worst kind of wrong answer.
 *
 * `BaselineCache` is an interface on purpose. `validation_baselines` already exists in the
 * schema (added in migration v2), and Step 8 owns the store; this module ships a file-backed
 * implementation so the sandbox is usable and testable on its own, and Step 8 can swap in a
 * SQLite-backed one without the runner noticing.
 *
 * Deliberately NOT cached: the head run. It is unique per generated diff, and a stale head result
 * would be a correctness bug rather than a saving.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { PhaseSpec, SandboxLimits, SandboxRunResult } from "./types.js";

/**
 * Bumped whenever the shape of `SandboxRunResult` or the semantics of a phase change. An old
 * entry then simply misses instead of being deserialised into a different meaning.
 */
export const BASELINE_FORMAT_VERSION = 1;

/** Everything that legitimately identifies a baseline. */
export interface BaselineKeyInput {
  /** Stable repo identity — `owner/name` or the repo row id. Must not vary per opportunity. */
  repoKey: string;
  /** The pinned base sha the worktree was at. */
  baseSha: string;
  /** The image the phases ran in — a different toolchain image is a different baseline. */
  image: string;
  /** The exact phases. Order, ids, commands, kinds and network flags all participate. */
  phases: readonly PhaseSpec[];
  /**
   * The resource ceilings the phases ran under.
   *
   * In the key for the same reason the command set is: memory, cpus and the per-phase timeouts are
   * exactly the inputs that decide whether a heavy suite OOMs or times out. Cache a baseline at the
   * default 2048 MB, run head at 512, and every test that dies at head is reported as `regressed`
   * against a base that had four times the memory — a confident, wrong answer, which is the one
   * category of error this module's doc calls out as costing a re-generate. Omitted ⇒ the defaults,
   * so an existing caller keys the same way it always did.
   */
  limits?: SandboxLimits;
}

/**
 * Derive the cache key. Stable across processes and machines: it hashes only declared inputs,
 * never a timestamp, a path, or an object identity.
 */
export function baselineKey(input: BaselineKeyInput): string {
  const canonical = JSON.stringify({
    v: BASELINE_FORMAT_VERSION,
    repo: input.repoKey,
    sha: input.baseSha,
    image: input.image,
    phases: input.phases.map((p) => ({
      id: p.id,
      kind: p.kind,
      command: p.command,
      network: p.network,
      reporter: p.reporter ?? "auto",
    })),
    limits: {
      memoryMb: input.limits?.memoryMb ?? null,
      cpus: input.limits?.cpus ?? null,
      pidsLimit: input.limits?.pidsLimit ?? null,
      setupTimeoutMs: input.limits?.setupTimeoutMs ?? null,
      testTimeoutMs: input.limits?.testTimeoutMs ?? null,
    },
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/** A cached baseline plus the metadata needed to decide whether it is still worth trusting. */
export interface CachedBaseline {
  key: string;
  repoKey: string;
  baseSha: string;
  storedAt: string;
  formatVersion: number;
  result: SandboxRunResult;
}

/** Storage for baselines. Implement over `validation_baselines` in Step 8. */
export interface BaselineCache {
  get(key: string): Promise<CachedBaseline | null>;
  put(entry: CachedBaseline): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * A JSON-file cache under `data/sandbox/baselines/`.
 *
 * Chosen over "just use SQLite" because `src/store/` belongs to another step and because a
 * baseline is a fat blob with no query surface — it is only ever fetched by its exact key. Files
 * also make a stale entry trivially inspectable and deletable by hand, which matters the first
 * time a cached baseline is suspected of lying.
 */
export class FileBaselineCache implements BaselineCache {
  constructor(private readonly dir: string = join(process.cwd(), "data", "sandbox", "baselines")) {}

  private path(key: string): string {
    // Keys are hex from `baselineKey`; reject anything else rather than build a path from it.
    if (!/^[0-9a-f]{8,64}$/.test(key)) throw new Error(`invalid baseline key: ${key}`);
    return join(this.dir, `${key}.json`);
  }

  async get(key: string): Promise<CachedBaseline | null> {
    const file = this.path(key);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as CachedBaseline;
      if (parsed.formatVersion !== BASELINE_FORMAT_VERSION) return null;
      return parsed;
    } catch {
      // A truncated write (power loss mid-run) must be a miss, never a crash.
      return null;
    }
  }

  async put(entry: CachedBaseline): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    const file = this.path(entry.key);
    const tmp = `${file}.tmp`;
    // Write-then-rename, which is what makes the "a reader never sees a partial file" claim true.
    // This used to write the temp file and then TRUNCATE-AND-REWRITE the destination from it — a
    // plain `writeFileSync(file, readFileSync(tmp))`, with a comment describing a rename that the
    // code did not perform. `renameSync` over an existing file is a MoveFileEx replace on NTFS.
    writeFileSync(tmp, JSON.stringify(entry, null, 2), "utf8");
    renameSync(tmp, file);
  }

  async delete(key: string): Promise<void> {
    const file = this.path(key);
    if (existsSync(file)) unlinkSync(file);
  }

  /** Drop entries older than `maxAgeMs`. Returns the keys removed. For a future `gfh prune`. */
  prune(maxAgeMs: number): string[] {
    if (!existsSync(this.dir)) return [];
    const removed: string[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      const file = join(this.dir, name);
      if (Date.now() - statSync(file).mtimeMs > maxAgeMs) {
        unlinkSync(file);
        removed.push(name.replace(/\.json$/, ""));
      }
    }
    return removed;
  }
}

/** What `withBaseline` did — `cached: true` means the expensive run was avoided entirely. */
export interface BaselineLookup {
  key: string;
  cached: boolean;
  result: SandboxRunResult;
  /**
   * Why the fresh run was NOT written to the cache, or null when it was (or when this was a hit).
   *
   * Surfaced rather than silent so a caller can log "baseline not cached: the base run timed out"
   * instead of quietly re-paying for the same run on every opportunity.
   */
  notCachedReason: string | null;
}

/**
 * Fetch a baseline from the cache, or produce one with `run` and store it.
 *
 * NOTHING THAT WAS NOT FULLY OBSERVED IS EVER STORED. `sandbox-error` was already excluded, but
 * that predicate was too narrow: a run whose test phase was killed by the wall clock or the memory
 * cgroup used to carry `outcome: "tests-failed"`, indistinguishable from a legitimately red suite,
 * and was cached. Verified end to end — a `sleep 300` base run under a 6s ceiling was written to
 * the cache, and every later comparison against it saw `killedBy: "timeout"` → `unknown` → every
 * test `inconclusive`, forever, while the summary read "no regressions". One unlucky slow run — a
 * cold `npm ci`, a laptop that slept, a docker restart — silently disabled real validation for
 * that repo at that sha, and it failed QUIET. The cache has no expiry of its own (`prune` exists
 * and has no caller), so "forever" is literal.
 *
 * A `setup-failed` baseline IS still stored — that is a real, reproducible fact about the repo at
 * that sha, and re-discovering it for every opportunity is exactly the waste this cache exists to
 * avoid.
 */
export async function withBaseline(
  input: BaselineKeyInput,
  cache: BaselineCache,
  run: () => Promise<SandboxRunResult>,
): Promise<BaselineLookup> {
  const key = baselineKey(input);
  const hit = await cache.get(key);
  if (hit) return { key, cached: true, result: hit.result, notCachedReason: null };

  const result = await run();
  const killed = result.phases.find(
    (p) =>
      p.killedBy === "timeout" ||
      p.killedBy === "oom" ||
      p.killedBy === "aborted" ||
      p.killedBy === "docker-error",
  );
  const notCachedReason =
    result.outcome === "sandbox-error"
      ? "the sandbox itself failed — that is a fact about docker, not about the repo"
      : result.outcome === "run-incomplete" || killed
        ? `phase "${killed?.id ?? "?"}" ended: ${killed?.killedBy ?? "incomplete"} — the run did not ` +
          `observe the suite, so it is not a baseline`
        : null;

  if (notCachedReason === null) {
    await cache.put({
      key,
      repoKey: input.repoKey,
      baseSha: input.baseSha,
      storedAt: new Date().toISOString(),
      formatVersion: BASELINE_FORMAT_VERSION,
      result,
    });
  }
  return { key, cached: false, result, notCachedReason };
}
