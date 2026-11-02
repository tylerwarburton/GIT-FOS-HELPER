/**
 * The preconditions generate must pass before it is allowed to spend anything.
 *
 * Generate is the first expensive, operator-facing spend in the pipeline — an agentic sonnet run
 * inside a checkout, ceiling $1.50 — and it is the first stage whose output a human is expected to
 * ship. That combination is why every gate in the system converges here.
 *
 * THE ELECTION GATE (operator-mandated). Discovery of repos and discovery of opportunities may be
 * automatic. Deciding which opportunities are actually worked on may not. The operator's words:
 * they do not want tokens spent producing a PR they never intended to submit. So generate REFUSES
 * — it does not warn — unless BOTH of these are true:
 *
 *   1. the opportunity is explicitly ELECTED (`elected_at`), and
 *   2. its repo is explicitly APPROVED FOR WORK (`repos.work_approved_at`).
 *
 * Two gates rather than one because they answer different questions. "Is this a good change?" is
 * per-opportunity. "Should we be opening pull requests in this project at all?" is per-repo, and a
 * good change in a project that does not want outside contributions is still a bad idea.
 *
 * The check runs BEFORE the worktree is created and BEFORE any `claude` process is spawned. Not
 * one token. Everything here is a pure function over already-loaded rows precisely so it cannot
 * accidentally end up downstream of an await that costs money.
 *
 * `--force` exists, is CLI-only, and logs loudly. There is no bypass over HTTP: nothing in this
 * module reads a request, and the job parameter that carries the flag is only ever set by the
 * command line.
 */

import type { Opportunity, OpportunityStatus, Repo } from "../types.js";

/** Which precondition was missing. Stable strings — the UI and the CLI both branch on them. */
export type MissingGate =
  | "opportunity-not-elected"
  | "opportunity-dismissed"
  | "repo-not-approved"
  | "repo-blacklisted";

const GATE_REMEDY: Record<MissingGate, (opp: Opportunity, repo: Repo) => string> = {
  "opportunity-not-elected": (opp) =>
    `opportunity #${opp.id} has not been elected. Run: gfh elect ${opp.id}`,
  "opportunity-dismissed": (opp) =>
    `opportunity #${opp.id} was dismissed (${opp.decisionNote ?? "no reason recorded"}). ` +
    `Re-elect it deliberately if that was wrong: gfh elect ${opp.id}`,
  "repo-not-approved": (_opp, repo) =>
    `repo ${repo.fullName} (#${repo.id}) is not approved for work. Run: gfh approve-repo ${repo.id}`,
  "repo-blacklisted": (_opp, repo) =>
    `repo ${repo.fullName} (#${repo.id}) is blacklisted` +
    (repo.rejectReason ? `: ${repo.rejectReason}` : "") +
    `. It will never be sent to a model again.`,
};

/**
 * Refusal to spend because a human gate was not passed.
 *
 * Carries the machine-readable list as well as the message so the console can render the exact
 * buttons that would unblock it, rather than making the operator parse prose.
 */
export class ElectionGateError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly repoId: number,
    readonly missing: MissingGate[],
    message: string,
  ) {
    super(message);
    this.name = "ElectionGateError";
  }
}

/** Statuses that mean a human took this opportunity out of the funnel. */
const DISMISSED_STATUSES: OpportunityStatus[] = ["ignored", "discarded", "withdrawn"];

/** Every gate this opportunity/repo pair currently fails, in the order a human would fix them. */
export function missingGates(opp: Opportunity, repo: Repo): MissingGate[] {
  const missing: MissingGate[] = [];
  if (repo.status === "blacklisted" || repo.rejectReason) missing.push("repo-blacklisted");
  if (!repo.workApprovedAt) missing.push("repo-not-approved");
  if (DISMISSED_STATUSES.includes(opp.status)) missing.push("opportunity-dismissed");
  if (!opp.electedAt) missing.push("opportunity-not-elected");
  return missing;
}

/** True when generate would be allowed to run right now (ignoring budget and PR limits). */
export function passesElectionGate(opp: Opportunity, repo: Repo): boolean {
  return missingGates(opp, repo).length === 0;
}

export interface GateOptions {
  /**
   * Bypass the election gate. CLI-only, explicit, and loud — never wire this to an HTTP handler.
   * A blacklisted repo is NOT bypassable: that is a policy decision, not a workflow step.
   */
  force?: boolean;
  /** Where the bypass warning goes (the job log). Defaults to console.warn. */
  log?: (msg: string) => void;
}

/**
 * Throw unless every human gate has been passed. Call this FIRST — before the worktree, before
 * the budget check, and a long way before anything spawns.
 *
 * @throws ElectionGateError naming exactly which gates are missing and the command that fixes each.
 */
export function assertElectionGate(opp: Opportunity, repo: Repo, o: GateOptions = {}): void {
  const missing = missingGates(opp, repo);
  if (missing.length === 0) return;

  // A blacklist is a policy verdict ("never touch this project"), not a workflow step, so it
  // survives --force. Everything else is a human gate the human may knowingly step over.
  const unforgivable = missing.filter((m) => m === "repo-blacklisted");
  if (o.force && unforgivable.length === 0) {
    const warn = o.log ?? ((msg: string) => console.warn(msg));
    warn(
      `⚠ HUMAN GATE BYPASSED (--force) for opportunity #${opp.id} on ${repo.fullName}: ` +
        `${missing.join(", ")}. This spends money on work no human elected. ` +
        `Recorded on the run row.`,
    );
    return;
  }

  const remedies = (unforgivable.length ? unforgivable : missing)
    .map((m) => `  - ${GATE_REMEDY[m](opp, repo)}`)
    .join("\n");
  throw new ElectionGateError(
    opp.id,
    repo.id,
    missing,
    `refusing to spend on generate for opportunity #${opp.id} (${repo.fullName}): ` +
      `a human gate has not been passed.\n${remedies}`,
  );
}

// ---------------------------------------------------------------------------
// The opportunity state machine
// ---------------------------------------------------------------------------

/**
 * Legal status transitions.
 *
 * Until this build every opportunity row sat at `identified` forever and 13 of the 14 statuses
 * were unreachable, so nothing was ever wrong — and nothing was ever checked either. Now that the
 * status genuinely moves, an illegal move is a bug that would otherwise surface as a PR opened
 * from a diff nobody validated. Illegal transitions throw.
 *
 * The table is complete rather than generate-only on purpose: validate (Step 8) and submit
 * (Step 7) should assert against the same table instead of each inventing their own view of the
 * lifecycle. Extend it here; do not fork it.
 */
export const OPPORTUNITY_TRANSITIONS: Readonly<
  Record<OpportunityStatus, readonly OpportunityStatus[]>
> = Object.freeze({
  // The generate stage owns the first row: identified → generating → generated, plus the honest
  // no-op path back to identified when the model declines in scope.
  identified: ["generating", "ignored", "discarded"],
  generating: ["generated", "identified", "discarded", "ignored"],
  generated: [
    "generating", // re-generate over the same opportunity
    "validating",
    "validated",
    "approved", // approve-without-validation, recorded verbatim in decision_note
    "changes_requested",
    "discarded",
    "ignored",
  ],
  validating: ["validated", "generated", "discarded"],
  validated: ["approved", "changes_requested", "generating", "discarded", "ignored"],
  approved: ["submitting", "changes_requested", "generating", "discarded"],
  submitting: ["submitted", "approved", "discarded"],
  submitted: ["merged", "rejected", "changes_requested", "withdrawn", "ignored"],
  merged: [],
  rejected: ["generating", "changes_requested", "discarded", "ignored"],
  changes_requested: ["generating", "discarded", "ignored"],
  ignored: ["identified"],
  withdrawn: ["ignored", "identified"],
  discarded: ["identified"],
});

/** Statuses a generate run may legally start from. Derived, so it can never drift from the table. */
export const GENERATE_START_STATUSES: OpportunityStatus[] = (
  Object.keys(OPPORTUNITY_TRANSITIONS) as OpportunityStatus[]
).filter((s) => OPPORTUNITY_TRANSITIONS[s].includes("generating"));

/** Thrown when a stage tries to move an opportunity somewhere the lifecycle does not allow. */
export class IllegalTransitionError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly from: OpportunityStatus,
    readonly to: OpportunityStatus,
  ) {
    super(
      `opportunity #${opportunityId}: illegal transition ${from} → ${to}. ` +
        `Legal from "${from}": ${OPPORTUNITY_TRANSITIONS[from].join(", ") || "(terminal)"}.`,
    );
    this.name = "IllegalTransitionError";
  }
}

/** True when `from → to` is a legal move (a self-transition always is). */
export function canTransition(from: OpportunityStatus, to: OpportunityStatus): boolean {
  return from === to || OPPORTUNITY_TRANSITIONS[from].includes(to);
}

/**
 * Assert a status move is legal.
 *
 * @throws IllegalTransitionError naming both statuses and every legal destination.
 */
export function assertTransition(
  opportunityId: number,
  from: OpportunityStatus,
  to: OpportunityStatus,
): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(opportunityId, from, to);
}

/**
 * Thrown when a repo already has as many open pull requests as the brief allows.
 *
 * `countOpenSubmissionsForRepo` and `brief.maxOpenPrsPerRepo` have both existed since day one
 * with zero readers, while DESIGN.md:19 claimed the state store enforced the invariant. This is
 * where it becomes true. Checking it at GENERATE rather than only at submit is the cost argument:
 * an unshippable change should cost $0.00, not $1.50.
 */
export class OpenPrLimitError extends Error {
  constructor(
    readonly repoId: number,
    readonly open: number,
    readonly limit: number,
    repoFullName: string,
  ) {
    super(
      limit === 0
        ? `submissions are disabled by the brief (maxOpenPrsPerRepo: 0), so there is nothing ` +
          `${repoFullName} could ship. Set it to a positive number, or to null for unlimited.`
        : `${repoFullName} already has ${open} open submission${open === 1 ? "" : "s"} ` +
          `(limit ${limit}). Land or withdraw it before generating another change — ` +
          `raise maxOpenPrsPerRepo in the brief if that is genuinely what you want.`,
    );
    this.name = "OpenPrLimitError";
  }
}

/**
 * Enforce one-open-PR-per-repo before any spend.
 *
 * Dry-run submissions do not count: `countOpenSubmissionsForRepo` excludes them, so a rehearsal
 * never consumes the repo's one real PR slot.
 *
 * @param maxOpenPrsPerRepo `null` = unlimited. `0` = ZERO, i.e. submissions are disabled. That
 *   used to be inverted — `<= 0` returned early, so an operator who set 0 to stop the tool
 *   opening pull requests got *unbounded* pull requests. `null` is the spelling for unlimited
 *   precisely so the number zero can mean the number zero.
 */
export function assertOpenPrHeadroom(
  repo: Pick<Repo, "id" | "fullName">,
  openSubmissions: number,
  maxOpenPrsPerRepo: number | null,
): void {
  if (maxOpenPrsPerRepo == null) return;
  if (maxOpenPrsPerRepo > 0 && openSubmissions < maxOpenPrsPerRepo) return;
  throw new OpenPrLimitError(repo.id, openSubmissions, maxOpenPrsPerRepo, repo.fullName);
}

/**
 * True when this repo has room for another submission. The read-only twin of
 * `assertOpenPrHeadroom`, so the console and the server cannot disagree with the enforcement.
 */
export function hasOpenPrHeadroom(openSubmissions: number, maxOpenPrsPerRepo: number | null): boolean {
  if (maxOpenPrsPerRepo == null) return true;
  return maxOpenPrsPerRepo > 0 && openSubmissions < maxOpenPrsPerRepo;
}

/**
 * Thrown when another generate run holds the opportunity's lease.
 *
 * `resource_key` already serialises jobs on one opportunity within the registry, but a lease is
 * cross-process and survives a crash, so it also catches a detached worker that is still running
 * while a second process decides to start.
 */
export class LeaseHeldError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly leaseUntil: string,
  ) {
    super(
      `opportunity #${opportunityId} is already being generated (lease held until ${leaseUntil}). ` +
        `Wait for it, or cancel that job with: gfh jobs`,
    );
    this.name = "LeaseHeldError";
  }
}

/** Throw if a live lease is held. An expired lease is treated as free — the holder is gone. */
export function assertLeaseFree(opp: Opportunity, at: Date = new Date()): void {
  if (!opp.leaseUntil) return;
  if (Date.parse(opp.leaseUntil) <= at.getTime()) return;
  throw new LeaseHeldError(opp.id, opp.leaseUntil);
}
