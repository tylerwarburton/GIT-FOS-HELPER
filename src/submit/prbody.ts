/**
 * The exact text that gets posted to a stranger's repository.
 *
 * Everything else in the submit stage is about *whether* to send; this module is about *what*.
 * Three properties matter, and each of them is a failure that would be visible to a maintainer:
 *
 * **1. The stored draft is a draft, not a commitment.** Generate already produced `prTitle`/
 * `prBody` (filling out the repository's own `.github/PULL_REQUEST_TEMPLATE.md`, read off the
 * worktree at zero tokens). The approve sheet presents that text as editable and writes the
 * operator's version back with `setOpportunityPrText`. What this module renders is therefore the
 * last transformation before the network, not a fresh generation — it must never overwrite an
 * operator edit, only append what is missing.
 *
 * **2. Local paths must never leak.** The body is assembled on a machine where the change lives at
 * `C:\REPO\GIT-FOS-HELPER\data\worktrees\owner__name\opp-7`. A body that quotes that path tells a
 * maintainer nothing and tells everyone else exactly how the sausage was made. Absolute paths are
 * redacted rather than trusted not to appear.
 *
 * **3. AI assistance is disclosed by default.** A growing number of projects require it, several
 * of the ones this tool targets say so in CONTRIBUTING, and quietly omitting it is the single
 * fastest way to get an account banned. It is a brief key (`aiDisclosure: false` turns it off), not
 * a hardcoded string, but the default is on.
 *
 * Nothing here calls a model. It is string assembly over text that was already paid for.
 */

import type { Brief } from "../config/brief.js";
import type { Opportunity, Repo } from "../types.js";

/** What `renderPr` produced, plus anything the operator should look at before approving. */
export interface RenderedPr {
  title: string;
  body: string;
  /** Non-fatal observations: an empty draft, a redacted path, a missing template. */
  warnings: string[];
}

export interface RenderPrInput {
  opp: Opportunity;
  repo: Repo;
  brief: Brief;
  /** The repository's own PR template, read off the worktree. Used only when the draft is empty. */
  prTemplate?: string;
  /** Absolute paths to scrub out of the body (worktree, clone, repo root). */
  redactPaths?: string[];
  /** Human summary of the validate stage, when one has run. */
  validationSummary?: string | null;
}

/**
 * Default disclosure. Short, factual, and states the thing a maintainer actually wants to know:
 * a human read it. Overridable with `brief.aiDisclosure` (a string replaces it, `false` removes
 * it entirely).
 */
export const DEFAULT_AI_DISCLOSURE =
  "_This change was drafted with AI assistance and reviewed by a human before submission._";

/** GitHub rejects bodies past 65,536 characters; stop well short and say so in the text. */
const BODY_LIMIT = 60_000;
const TITLE_SOFT_LIMIT = 100;

/** Resolve `brief.aiDisclosure`: `false` omits the sentence, a string replaces it, null keeps it. */
function disclosureFor(brief: Brief): string | null {
  const raw = brief.aiDisclosure;
  if (raw === false) return null;
  if (typeof raw === "string") return raw.trim() || null;
  return DEFAULT_AI_DISCLOSURE;
}

/**
 * Replace absolute local paths with a neutral placeholder.
 *
 * Windows and POSIX separators are both normalised before matching because the same path arrives
 * as `C:\REPO\…` from `path.resolve` and as `C:/REPO/…` from git output, and a body can contain
 * either. Longest paths are redacted first so a nested worktree path is not half-replaced by its
 * parent clone path.
 */
export function redactLocalPaths(text: string, roots: readonly string[]): string {
  let out = text;
  const targets = [...new Set(roots.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const root of targets) {
    for (const variant of [root, root.replace(/\\/g, "/"), root.replace(/\//g, "\\")]) {
      if (!variant) continue;
      // Escape for a literal regex, then also allow either separator at each boundary.
      const pattern = variant
        .replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
        .replace(/\\\\|\\\//g, "[\\\\/]");
      out = out.replace(new RegExp(pattern, "gi"), "<local path>");
    }
  }
  return out;
}

/** One-line human summary of a validate-stage result blob, or null when nothing has run. */
export function summariseValidation(validation: Record<string, unknown> | null): string | null {
  if (!validation) return null;
  const regressions = Array.isArray(validation.regressions) ? validation.regressions : [];
  const criterionMet = validation.criterionMet;
  const parts: string[] = [];
  parts.push(regressions.length === 0 ? "no regressions detected" : `${regressions.length} regression(s): ${regressions.join(", ")}`);
  if (criterionMet === true) parts.push("success criterion met");
  else if (criterionMet === false) parts.push("success criterion NOT met");
  return parts.join("; ");
}

/**
 * Build the final title and body for one opportunity.
 *
 * @returns The exact text that would be posted, plus warnings. Pure — it reads no files and makes
 *          no network calls, so the dry run and the live run render byte-identical output.
 */
export function renderPr(input: RenderPrInput): RenderedPr {
  const { opp, repo, brief } = input;
  const warnings: string[] = [];

  // --- title ---------------------------------------------------------------
  let title = (opp.prTitle ?? "").replace(/\s+/g, " ").trim();
  if (!title) {
    title = opp.title.replace(/\s+/g, " ").trim();
    warnings.push("no generated PR title; falling back to the opportunity title.");
  }
  if (title.length > TITLE_SOFT_LIMIT) {
    warnings.push(`PR title is ${title.length} characters — most projects prefer under 72.`);
  }

  // --- body ----------------------------------------------------------------
  let body = (opp.prBody ?? "").trim();
  if (!body) {
    warnings.push(
      "no generated PR body; assembling one from the opportunity description and criterion. " +
        "Edit it before approving.",
    );
    body = fallbackBody(opp, input.prTemplate);
  }

  const validation = input.validationSummary ?? null;
  if (validation && !/## verification/i.test(body)) {
    body += `\n\n## Verification\n${validation}`;
  }
  if (!validation && !opp.validation) {
    warnings.push(
      "this change has not been validated (no test/lint/build run recorded). The body must not " +
        "claim it was.",
    );
  }

  const disclosure = disclosureFor(brief);
  if (disclosure && !body.toLowerCase().includes("ai assistance")) {
    body += `\n\n${disclosure}`;
  }

  const before = body;
  body = redactLocalPaths(body, input.redactPaths ?? []);
  if (body !== before) {
    warnings.push("a local filesystem path was found in the PR body and has been redacted.");
  }

  if (body.length > BODY_LIMIT) {
    warnings.push(`PR body was ${body.length} characters and has been truncated to ${BODY_LIMIT}.`);
    body = `${body.slice(0, BODY_LIMIT)}\n\n_(truncated)_`;
  }

  if (repo.health?.hasPrTemplate && !input.prTemplate) {
    warnings.push(
      `${repo.fullName} publishes a pull request template but none was found in the worktree; ` +
        `the body may not follow it.`,
    );
  }

  return { title, body: body.trim(), warnings };
}

/**
 * Last-resort body when generate produced none.
 *
 * Written to be obviously a skeleton: an under-specified PR the operator edits is far better than
 * a confident one nobody wrote.
 */
function fallbackBody(opp: Opportunity, template?: string): string {
  const sections = [
    `## What\n${opp.description.trim()}`,
    `## Why\n${opp.title.trim()}`,
    `## How to verify\n${opp.successCriterion.trim()}`,
  ];
  if (template?.trim()) {
    sections.push(
      `---\n\n<!-- The project's PR template follows; fill it in before submitting. -->\n${template.trim()}`,
    );
  }
  return sections.join("\n\n");
}
