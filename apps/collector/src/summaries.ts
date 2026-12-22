import { buildStatePage, CHARS_PER_TOKEN, DEFAULT_MAX_INPUT_TOKENS, LlmRefusal, writeDigest, type HashedSession, type Llm, type UploadDigest } from '@context-hub/core';
import { AntigravityLimitError, AntigravityModelError, AntigravitySignInError, AntigravityTimeoutError } from './antigravity-llm.js';
import { ClaudeSignInError, ClaudeTimeoutError, UsageLimitError } from './claude-llm.js';
import { SUMMARY_CAP } from './config.js';
import type { GitCheck } from './git-check.js';
import { deletePage, getPageInputs, getSession, listProjectDigests, putDigest, putPage, type Remote } from './upload.js';

/** A long session is digested in parts of this many characters, as the server does. */
export const MAX_CHARS = DEFAULT_MAX_INPUT_TOKENS * CHARS_PER_TOKEN;

/** How many more summaries this run may write, and why it stopped writing them, if it did. */
export interface Budget {
  /** Null when the cap is lifted (--all). */
  left: number | null;
  /** Set when Claude cannot be used for the rest of the run (usage limit, not signed in). The text says why. */
  stopped: string | null;
}

export const newBudget = (all: boolean | undefined): Budget => ({ left: all ? null : SUMMARY_CAP, stopped: null });

export const budgetOpen = (b: Budget): boolean => b.stopped === null && (b.left === null || b.left > 0);

export function spend(b: Budget): void {
  if (b.left !== null) b.left--;
}

const clock = (iso: string): string => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** The reason a failed model call ends the run's model work, or null for a failure of that one session only. */
export function stopReason(e: unknown): string | null {
  if (e instanceof UsageLimitError) {
    const when = e.resetsAt !== null ? clock(e.resetsAt) : e.resetsText;
    return when === null ? 'Claude usage limit reached' : `Claude usage limit reached (resets ${when})`;
  }
  if (e instanceof ClaudeSignInError) return 'Claude Code is not signed in, or its login expired. Run: claude auth login';
  if (e instanceof ClaudeTimeoutError) return `${e.message}, so summaries stopped for this run`;
  if (e instanceof AntigravityLimitError) return 'Antigravity usage limit reached';
  if (e instanceof AntigravitySignInError) return 'Antigravity is not signed in. Run: agy';
  if (e instanceof AntigravityModelError) {
    const listed = e.available.length > 0 ? ` It lists: ${e.available.join(', ')}.` : '';
    return `Antigravity does not know the model "${e.model}".${listed} Run hub summaries antigravity-model <name> with one it lists, or hub summaries provider claude-code`;
  }
  if (e instanceof AntigravityTimeoutError) return `${e.message}, so summaries stopped for this run`;
  return null;
}

/**
 * Writes the summary to send with a session. A refusal does not change on
 * retry, so it is returned as the outcome. Every other failure is thrown.
 */
export async function summarize(
  llm: Llm,
  session: HashedSession,
  maxChars: number = MAX_CHARS,
  onPart?: (index: number, total: number) => void,
): Promise<UploadDigest> {
  try {
    const body = await writeDigest(llm, { project: session.project_key, title: session.title, messages: session.messages }, maxChars, onPart);
    return { body, model: llm.model };
  } catch (e) {
    if (e instanceof LlmRefusal) return { refused: e.category, model: llm.model };
    throw e;
  }
}

export interface SessionRef {
  project: string;
  session: string;
}

/** A state page this run did not write, and why. The hub shows the reason on its Overview. */
export interface PageLeft {
  project: string;
  reason: string;
}

/**
 * Writes the summaries the hub still owes after a re-clean: the old summary was
 * taken away, so the session waits for a new one. Each is uploaded on its own.
 */
export async function catchUpOwed(
  remote: Remote,
  llm: Llm,
  projects: string[],
  budget: Budget,
  /** For a progress line: called before each owed summary, and before each part of a long one. */
  onProgress?: (p: { done: number; project: string; part?: { index: number; total: number } }) => void,
): Promise<{ written: SessionRef[]; waiting: number; failure: string | null; stillOwed: string[] }> {
  let done = 0;
  const written: SessionRef[] = [];
  const stillOwed = new Set<string>();
  let failure: string | null = null;
  let waiting = 0;
  for (const project of projects) {
    const owed = (await listProjectDigests(remote, project))
      .filter((s) => s.summary_to_follow)
      .sort((a, b) => (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? ''));
    for (const entry of owed) {
      if (!budgetOpen(budget)) {
        waiting++;
        stillOwed.add(project);
        continue;
      }
      const ref = { source: entry.source, id: entry.id };
      try {
        const session = await getSession(remote, ref);
        if (session.messages.length > 0) spend(budget);
        const n = ++done;
        onProgress?.({ done: n, project });
        const digest = await summarize(llm, session, MAX_CHARS, (index, total) => onProgress?.({ done: n, project, part: { index, total } }));
        // 'moved' means the session changed since; its own upload brings a fresh summary.
        if ((await putDigest(remote, ref, session.content_hash, digest)) === 'saved' && 'body' in digest) written.push({ project, session: `${entry.source}:${entry.id}` });
      } catch (e) {
        const stop = stopReason(e);
        if (stop !== null) budget.stopped = stop;
        else failure = `summary failed: ${(e as Error).message}`;
        waiting++;
        stillOwed.add(project);
      }
    }
  }
  return { written, waiting, failure, stillOwed: [...stillOwed] };
}

/** A refused page save is read, rebuilt and tried again this many times before the page is left for a later sync. */
const PAGE_RETRIES = 2;

/**
 * Writes the state page of each project from the hub's digests and uploads it
 * with the version it started from. A page the hub refuses is rebuilt from fresh
 * inputs; after the retries it is left for a later sync. Pages do not use up the
 * summary cap. A usage limit ends the work and leaves every remaining page.
 */
export async function updatePages(
  remote: Remote,
  llm: Llm,
  keys: string[],
  budget: Budget,
  opts: {
    now: string;
    maxChars: number;
    forceRebuild?: boolean;
    onPage?: (done: number, total: number, key: string) => void;
    /** What each project's page is checked against, when its checkout is on this computer. */
    git?: Map<string, GitCheck>;
    /** Keys that are here only because git changed: with no page yet there is nothing to check, and they are never rebuilt for it. */
    gitOnly?: Set<string>;
  },
): Promise<{ updated: string[]; left: PageLeft[]; /** Keys saved with git facts. */ checked: string[] }> {
  const updated: string[] = [];
  const checked: string[] = [];
  const left: PageLeft[] = [];
  let done = 0;
  for (const key of keys) {
    if (budget.stopped !== null) {
      left.push({ project: key, reason: budget.stopped });
      continue;
    }
    opts.onPage?.(++done, keys.length, key);
    try {
      let saved = false;
      let skippedOnly = false;
      for (let attempt = 0; attempt <= PAGE_RETRIES && !saved; attempt++) {
        const inputs = await getPageInputs(remote, key);
        const check = opts.git?.get(key);
        const seen = inputs.page?.digests_through ?? 0;
        if (opts.gitOnly?.has(key) && (!inputs.page || inputs.digests.length === 0)) {
          left.push({ project: key, reason: 'no page to check yet' });
          skippedOnly = true;
          break;
        }
        const digests = inputs.digests.map(({ session_id, title, date, text }) => ({ session_id, title, date, text }));
        const fresh = inputs.digests.filter((d) => d.saved_seq > seen).map(({ session_id, title, date, text }) => ({ session_id, title, date, text }));
        const built = await buildStatePage(llm, {
          project: key,
          page: inputs.page && { summary: inputs.page.summary, body: inputs.page.body, rebuilt_at: inputs.page.rebuilt_at, dirty: inputs.page.dirty },
          digests,
          fresh,
          now: opts.now,
          maxChars: opts.maxChars,
          forceRebuild: opts.forceRebuild,
          ...(check ? { git: { facts: check.facts, as_of: check.as_of, section: check.section } } : {}),
        });
        if (built === null) {
          await deletePage(remote, key);
          saved = true;
          break;
        }
        const put = await putPage(remote, key, {
          summary: built.page.summary,
          body: built.page.body,
          model: llm.model,
          base_version: inputs.page?.version ?? null,
          through: inputs.through,
          full_rebuild: built.fullRebuild,
        });
        saved = put.ok;
      }
      if (skippedOnly) continue;
      if (saved) {
        updated.push(key);
        if (opts.git?.has(key)) checked.push(key);
      } else left.push({ project: key, reason: 'another computer changed the page while this one was saving it' });
    } catch (e) {
      const stop = stopReason(e);
      if (stop !== null) budget.stopped = stop;
      left.push({ project: key, reason: stop ?? `page failed: ${(e as Error).message}` });
    }
  }
  return { updated, left, checked };
}
