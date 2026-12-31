import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { sep } from 'node:path';
import { sanitizeSession, type HashedSession, type Llm, type PersonalConfig, type Trigger, type UploadDigest } from '@context-hub/core';
import { ALL_ADAPTERS, type Adapter, type RawSession, type SessionFile } from './adapters/index.js';
import { AntigravityLlm, FallbackLlm, findAntigravity } from './antigravity-llm.js';
import { ClaudeCodeLlm, findClaude } from './claude-llm.js';
import {
  antigravityModelOf,
  claudeModelOf,
  DEFAULT_SUMMARY_EFFORT,
  SUMMARY_CAP,
  loadConfig,
  loadPersonal,
  loadState,
  loadToken,
  saveState,
  settingsFingerprint,
  type Config,
  type State,
  type StateEntry,
} from './config.js';
import { discoverDocs, docId, readDoc } from './docs.js';
import { discoverGemini, readGemini } from './gemini.js';
import { prepareGitChecks } from './git-check.js';
import { realRunner, type CommandRunner } from './git-facts.js';
import { applyOverrides, checkoutFor, projectMatches, realGit, resolveProjectKey, type GitRunner } from './project.js';
import { budgetOpen, catchUpOwed, MAX_CHARS, newBudget, spend, stopReason, summarize, updatePages, type PageLeft, type SessionRef } from './summaries.js';
import { deleteRemote, getStatus, putSession, reportSyncRun, type HubStatus, type Remote } from './upload.js';

export type { SessionRef };

export interface SyncOptions {
  /** The user's home folder, where the tools keep their history. */
  home: string;
  /** Where the collector keeps its own files. */
  hubDir: string;
  dryRun?: boolean;
  project?: string;
  /** A session id, with or without the "<source>:" prefix. */
  session?: string;
  adapters?: Adapter[];
  git?: GitRunner;
  exists?: (path: string) => boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /**
   * Writes the summaries. Left out, Claude Code on this computer is used; null means it is not installed.
   * Tests pass a fake.
   */
  llm?: Llm | null;
  /**
   * Only uploads the folders of notes: no session is read, no summary or page is written, and the hub is
   * contacted only when a note changed. The run is not reported, so the hub's "last sync" stays about sessions.
   */
  docsOnly?: boolean;
  /** Lifts the cap on summaries written in this run. */
  all?: boolean;
  /** Called before each session or document that has to be read and possibly uploaded. */
  onProgress?: (p: SyncProgress) => void;
  /** What started this run, shown beside it in the hub's activity log. */
  trigger?: Trigger;
  /** The folder the sync was run from. If it is in a tracked project's repo, that project's checkout is remembered. */
  cwd?: string;
  /** Runs git and gh to check pages against git. Tests pass a fake. */
  run?: CommandRunner;
  /** The name the page's Git section gives this computer. Default: the host name. */
  computer?: string;
}

export interface SyncReport {
  uploaded: SessionRef[];
  wouldUpload: SessionRef[];
  /** Sessions whose summary was written in this run. */
  summarized: SessionRef[];
  /** What a dry run would summarize. No model is called. */
  wouldSummarize: SessionRef[];
  /** Documents whose file is gone, removed from the server. */
  deleted: SessionRef[];
  wouldDelete: SessionRef[];
  unchanged: number;
  secrets: Record<string, number>;
  personal: { session: string; type: string; count: number }[];
  warnings: { session: string; bad_lines: number; unknown_records: number; dropped_blocks: number }[];
  errors: string[];
  /** Sessions that did not go up because their summary could not be written, and why. */
  waiting: { count: number; reason: string | null };
  /** State pages written in this run, and those left for a later sync. */
  pages: { updated: string[]; left: PageLeft[] };
  /** Projects whose page was checked against git in this run, and those that could not be (not pages left behind). */
  git: { checked: string[]; skipped: PageLeft[] };
  /** Set when the run finished but the server could not be told about it. */
  reportError?: string;
}

interface Scanned {
  file: SessionFile;
  sessionKey: string;
  parentKey: string | null;
  projectKey: string;
  /** True when size and mtime match the state entry and settings are unchanged. */
  same: boolean;
  /** Present only when the file had to be parsed to learn its project. */
  raw: RawSession | null;
}

interface Scan {
  cfg: Config;
  state: State;
  fingerprint: string;
  /** The cleaning settings changed since the last complete sync, so every session is cleaned again. */
  recleaning: boolean;
  personal: PersonalConfig;
  items: Scanned[];
  errors: string[];
  read: (file: SessionFile) => RawSession;
}

/** Discovers every session file and works out its project key, parsing as little as possible. */
function scan(opts: Pick<SyncOptions, 'home' | 'hubDir' | 'adapters' | 'git' | 'exists' | 'docsOnly'>): Scan {
  const cfg = loadConfig(opts.hubDir);
  const entries = loadPersonal(opts.hubDir);
  const state = loadState(opts.hubDir);
  const fingerprint = settingsFingerprint(cfg, entries);
  const force = state.fingerprint !== fingerprint;
  const adapters = opts.docsOnly ? [] : (opts.adapters ?? ALL_ADAPTERS);
  const deps = { git: opts.git ?? realGit, exists: opts.exists ?? existsSync };
  const errors: string[] = [];

  const files: SessionFile[] = [];
  for (const adapter of adapters) {
    try {
      files.push(...adapter.discover(opts.home));
    } catch (e) {
      errors.push(`${adapter.source}: ${(e as Error).message}`);
    }
  }
  files.push(...discoverDocs(cfg.docs, errors));
  if (!opts.docsOnly) files.push(...discoverGemini(opts.hubDir, errors));
  files.sort((a, b) => Number(a.parent !== null) - Number(b.parent !== null)); // main sessions first

  const bySource = new Map(adapters.map((a) => [a.source, a]));
  const read = (file: SessionFile): RawSession =>
    file.source === 'doc' ? readDoc(file) : file.source === 'gemini' ? readGemini(file) : bySource.get(file.source)!.read(file);
  const keyOf = new Map<string, string>();
  const items: Scanned[] = [];

  for (const file of files) {
    const sessionKey = `${file.source}:${file.id}`;
    const parentKey = file.parent ? `${file.source}:${file.parent}` : null;
    const prev = state.files[file.path];
    const same = !force && !!prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs;

    let raw: RawSession | null = null;
    let projectKey: string;
    try {
      if (parentKey && keyOf.has(parentKey)) {
        projectKey = keyOf.get(parentKey)!;
      } else if (file.project_key !== undefined) {
        projectKey = applyOverrides(file.project_key, sessionKey, cfg);
      } else if (same) {
        projectKey = prev.project_key;
      } else {
        raw = read(file);
        const resolved = resolveProjectKey(
          { cwd: raw.cwd, cwds: raw.cwds, remoteHint: raw.remote_hint, pathHints: raw.path_hints },
          deps,
        );
        projectKey = applyOverrides(resolved, sessionKey, cfg);
      }
    } catch (e) {
      errors.push(`${sessionKey}: ${(e as Error).message}`);
      continue;
    }
    keyOf.set(sessionKey, projectKey);
    items.push({ file, sessionKey, parentKey, projectKey, same, raw });
  }

  return {
    cfg,
    state,
    fingerprint,
    recleaning: force,
    personal: { card: cfg.personal.card, list: cfg.personal.list, entries },
    items,
    errors,
    read,
  };
}

/** Whether this run uploads the project's sessions and documents. */
function projectSelected(projectKey: string, cfg: Config, opts: SyncOptions): boolean {
  if (opts.project) return cfg.tracked.includes(projectKey) && projectMatches(opts.project, projectKey);
  return cfg.tracked.includes(projectKey);
}

/** Uploaded documents whose file is gone from a folder that is still there. */
function vanishedDocs(s: Scan, opts: SyncOptions): { path: string; ref: SessionRef }[] {
  if (opts.session) return [];
  const present = new Set(s.items.map((i) => i.file.path));
  const out: { path: string; ref: SessionRef }[] = [];
  for (const [path, entry] of Object.entries(s.state.files)) {
    if (entry.hash === null || present.has(path)) continue;
    const folder = s.cfg.docs.find((f) => path.startsWith(f.path + sep));
    if (!folder || !existsSync(folder.path)) continue;
    const project = applyOverrides(folder.project, `doc:${docId(folder, path)}`, s.cfg);
    if (!projectSelected(project, s.cfg, opts)) continue;
    out.push({ path, ref: { project, session: `doc:${docId(folder, path)}` } });
  }
  return out;
}

function isSelected(item: Scanned, cfg: Config, opts: SyncOptions): boolean {
  if (opts.session) {
    const wanted = opts.session;
    const matches = (key: string | null) => key !== null && (key === wanted || key.slice(key.indexOf(':') + 1) === wanted);
    return matches(item.sessionKey) || matches(item.parentKey);
  }
  if (cfg.skipped.includes(item.sessionKey)) return false;
  if (item.parentKey && cfg.skipped.includes(item.parentKey)) return false;
  return projectSelected(item.projectKey, cfg, opts);
}

/** A changed session or document, read and cleaned, waiting to be uploaded. */
interface Work {
  item: Scanned;
  raw: RawSession;
  session: HashedSession;
  ref: SessionRef;
  prev: StateEntry | undefined;
  secrets: Record<string, number>;
  personal: Record<string, number>;
}

/**
 * Builds the local summary writer from this computer's settings. Claude Code is the default; Antigravity
 * is used only when chosen with `hub summaries provider antigravity` (only it) or `auto` (as a fallback).
 */
export function buildLlm(cfg: Config, home?: string): Llm | null {
  const effort = cfg.summaries?.effort ?? DEFAULT_SUMMARY_EFFORT;
  const provider = cfg.summaries?.provider ?? 'claude-code';

  const makeAgy = (): Llm | null => {
    const cmd = findAntigravity(home);
    return cmd === null ? null : new AntigravityLlm({ model: antigravityModelOf(cfg), effort, cmd, home });
  };
  const makeClaude = (): Llm | null => {
    const cmd = findClaude();
    return cmd === null ? null : new ClaudeCodeLlm({ model: claudeModelOf(cfg), effort, cmd });
  };

  if (provider === 'antigravity') return makeAgy();
  if (provider === 'claude-code') return makeClaude();
  const primary = makeClaude();
  const fallback = makeAgy();
  if (primary && fallback) return new FallbackLlm(primary, fallback);
  return primary ?? fallback;
}

/** One step of a sync, for a progress line: reading sessions, summarizing them, uploading without a summary, building pages. */
export interface SyncProgress {
  step: 'read' | 'owed' | 'summarize' | 'upload' | 'page';
  done: number;
  total: number;
  project: string;
  /** Set while a long session is summarized in parts. */
  part?: { index: number; total: number };
}

export async function runSync(opts: SyncOptions): Promise<SyncReport> {
  const s = scan(opts);
  const report: SyncReport = {
    uploaded: [],
    wouldUpload: [],
    summarized: [],
    wouldSummarize: [],
    deleted: [],
    wouldDelete: [],
    unchanged: 0,
    secrets: {},
    personal: [],
    warnings: [],
    errors: [...s.errors],
    waiting: { count: 0, reason: null },
    pages: { updated: [], left: [] },
    git: { checked: [], skipped: [] },
  };
  const dryRun = opts.dryRun === true;
  const now = opts.now ?? (() => new Date());

  const token = loadToken(opts.hubDir);
  let remote: Remote | null = null;
  if (!dryRun) {
    if (!s.cfg.server_url || !token) {
      report.errors.push('No server address or upload token. Run `hub init` first.');
      return report;
    }
    remote = { url: s.cfg.server_url, token, fetchImpl: opts.fetchImpl, ...(opts.trigger ? { trigger: opts.trigger } : {}) };
  }
  const llm: Llm | null = dryRun || opts.docsOnly ? null : opts.llm !== undefined ? opts.llm : buildLlm(s.cfg, opts.home);
  const budget = newBudget(opts.all);

  // Remember where each project is checked out, for the git check. Only a repo that resolves to the
  // very project it is filed under counts: a session assigned elsewhere says nothing about its folder.
  const resolveDeps = { git: opts.git ?? realGit, exists: opts.exists ?? existsSync };
  const checkouts = new Map<string, ReturnType<typeof checkoutFor>>();
  const rememberCheckout = (dir: string, sessionKey: string | null, projectKey: string): void => {
    if (dryRun) return;
    if (!checkouts.has(dir)) checkouts.set(dir, checkoutFor(dir, resolveDeps));
    const found = checkouts.get(dir);
    if (!found) return;
    const key = applyOverrides(found.key, sessionKey ?? '', { aliases: s.cfg.aliases, assignments: {} });
    if (key !== projectKey) return;
    s.state.repos = { ...s.state.repos, [projectKey]: found.path };
  };
  if (opts.cwd) {
    const found = checkoutFor(opts.cwd, resolveDeps);
    const key = found && applyOverrides(found.key, '', { aliases: s.cfg.aliases, assignments: {} });
    if (key && s.cfg.tracked.includes(key)) rememberCheckout(opts.cwd, null, key);
  }

  let stopped = false; // set after the first failed upload
  const total = s.items.filter((i) => isSelected(i, s.cfg, opts) && !(s.state.files[i.file.path]?.hash != null && i.same)).length;
  let done = 0;

  const remember = (w: Pick<Work, 'item'>, hash: string | null, syncedAt: string | null): void => {
    if (dryRun) return;
    const { file, projectKey } = w.item;
    s.state.files[file.path] = { size: file.size, mtimeMs: file.mtimeMs, project_key: projectKey, hash, synced_at: syncedAt };
  };

  // Read and clean everything that changed. Nothing is uploaded yet: a main session goes up with its summary.
  const works: Work[] = [];
  for (const item of s.items) {
    const { file, sessionKey, projectKey } = item;
    const prev = s.state.files[file.path];

    if (!isSelected(item, s.cfg, opts)) {
      if (prev) {
        if (!dryRun) prev.project_key = projectKey; // keep size, mtime and hash paired; only the cached key may move
      } else remember({ item }, null, null);
      continue;
    }
    if (prev && item.same && prev.hash !== null) {
      report.unchanged++;
      continue;
    }
    opts.onProgress?.({ step: 'read', done: ++done, total, project: projectKey });

    let raw: RawSession;
    try {
      raw = item.raw ?? s.read(file);
      if (raw.cwd) rememberCheckout(raw.cwd, sessionKey, projectKey);
    } catch (e) {
      report.errors.push(`${sessionKey}: ${(e as Error).message}`);
      continue;
    }

    const result = sanitizeSession(
      {
        source: raw.source,
        source_session_id: raw.source_session_id,
        account_id: raw.account_id,
        project_key: projectKey,
        parent: raw.parent,
        title: raw.title,
        cwd: raw.cwd,
        git_branch: raw.git_branch,
        messages: raw.messages,
      },
      s.personal,
    );

    if (prev?.hash === result.session.content_hash) {
      report.unchanged++;
      remember({ item }, prev.hash, prev.synced_at);
      continue;
    }
    works.push({ item, raw, session: result.session, ref: { project: projectKey, session: sessionKey }, prev, secrets: result.secrets, personal: result.personal });
  }

  /** Adds what cleaning found in a session to the report, once the session is uploaded (or listed in a dry run). */
  const recordFindings = (w: Work): void => {
    for (const [type, n] of Object.entries(w.secrets)) report.secrets[type] = (report.secrets[type] ?? 0) + n;
    for (const [type, count] of Object.entries(w.personal)) report.personal.push({ session: w.ref.session, type, count });
    const warn = w.raw.warnings;
    if (warn.bad_lines + warn.unknown_records + warn.dropped_blocks > 0) report.warnings.push({ session: w.ref.session, ...warn });
  };

  /** Uploads one session, with its summary if it has one. False when the upload failed, after which nothing more is sent. */
  const upload = async (w: Work, digest?: UploadDigest): Promise<boolean> => {
    if (dryRun) {
      report.wouldUpload.push(w.ref);
      recordFindings(w);
      return true;
    }
    try {
      await putSession(remote!, w.session, digest);
    } catch (e) {
      report.errors.push((e as Error).message);
      stopped = true;
      return false;
    }
    report.uploaded.push(w.ref);
    if (digest && 'body' in digest) report.summarized.push(w.ref);
    remember(w, w.session.content_hash, now().toISOString());
    recordFindings(w);
    return true;
  };

  const isDoc = (w: Work): boolean => w.item.file.source === 'doc';
  const isMain = (w: Work): boolean => w.item.file.parent === null && !isDoc(w);

  // Documents have no summary: they go up as they are.
  for (const w of works.filter(isDoc)) {
    if (stopped) break;
    await upload(w);
  }

  // The cleaning settings changed: every session already on the hub goes up again at once, so the old
  // text (which may hold what was just removed) is replaced. Its summary is written on a later sync.
  const recleaned = new Set<Work>();
  if (s.recleaning) {
    for (const w of works) {
      if (isDoc(w) || w.prev?.hash == null) continue;
      recleaned.add(w);
      if (stopped) continue;
      await upload(w, isMain(w) ? { summary_to_follow: true } : undefined);
    }
  }
  const fresh = works.filter((w) => !isDoc(w) && !recleaned.has(w));

  // Ask the hub what it needs from this computer.
  let status: HubStatus | null = null;
  if (!dryRun && !stopped && !opts.docsOnly) {
    try {
      status = await getStatus(remote!);
    } catch {
      status = null;
    }
  }

  let failure: string | null = null;
  /** Projects whose page waits for summaries still owed after a re-clean, so it is not rebuilt without them. */
  const deferred = new Set<string>(works.filter((w) => recleaned.has(w) && isMain(w)).map((w) => w.ref.project));
  let capHit = false;
  let notInstalled = false;
  let waiting = 0;

  // Summaries owed after an earlier re-clean come first.
  if (llm && status && (status.summaries_owed ?? 0) > 0 && !opts.session && !stopped) {
    const projects = s.cfg.tracked.filter((key) => !opts.project || projectMatches(opts.project, key));
    try {
      const owedTotal = status.summaries_owed ?? 0;
      const owed = await catchUpOwed(remote!, llm, projects, budget, (p) =>
        opts.onProgress?.({ step: 'owed', done: p.done, total: Math.max(owedTotal, p.done), project: p.project, part: p.part }),
      );
      report.summarized.push(...owed.written);
      waiting += owed.waiting;
      failure = owed.failure ?? failure;
      for (const key of owed.stillOwed) deferred.add(key);
    } catch (e) {
      report.errors.push((e as Error).message);
      stopped = true;
    }
  }

  // New and changed main sessions, newest first, each with its summary.
  const mains = fresh.filter(isMain).sort((a, b) => (b.session.last_activity_at ?? '').localeCompare(a.session.last_activity_at ?? ''));
  const subsOf = (w: Work): Work[] => fresh.filter((x) => x.item.parentKey === w.item.sessionKey);
  const mainKeys = new Set(mains.map((w) => w.item.sessionKey));
  // For the progress line: the summaries this run means to write (empty sessions need no model call), within the cap.
  const toSummarize = llm === null ? 0 : mains.filter((w) => w.session.messages.length > 0).length;
  const summaryTotal = budget.left === null ? toSummarize : Math.min(toSummarize, budget.left);
  let summaryDone = 0;
  let uploadDone = 0;

  for (const w of mains) {
    if (stopped) break;
    const quiet = w.session.messages.length === 0; // an empty session is summarized without a model call
    let digest: UploadDigest | undefined;

    if (dryRun) {
      if (quiet || budgetOpen(budget)) {
        if (!quiet) spend(budget);
        report.wouldSummarize.push(w.ref);
      } else {
        capHit = true;
        waiting++;
      }
      await upload(w);
      for (const sub of subsOf(w)) await upload(sub);
      continue;
    }

    if (llm === null) {
      if (status?.server_summaries !== true) {
        notInstalled = true;
        waiting++;
        continue;
      }
      // The hub writes this one with its own key.
      opts.onProgress?.({ step: 'upload', done: ++uploadDone, total: mains.length, project: w.ref.project });
    } else {
      if (!quiet && !budgetOpen(budget)) {
        if (budget.stopped === null) capHit = true;
        waiting++;
        continue;
      }
      if (!quiet) {
        spend(budget);
        opts.onProgress?.({ step: 'summarize', done: ++summaryDone, total: summaryTotal, project: w.ref.project });
      }
      try {
        const n = summaryDone;
        digest = await summarize(llm, w.session, MAX_CHARS, (index, total) =>
          opts.onProgress?.({ step: 'summarize', done: n, total: summaryTotal, project: w.ref.project, part: { index, total } }),
        );
      } catch (e) {
        const stop = stopReason(e);
        if (stop !== null) {
          budget.stopped = stop;
          waiting++;
          continue;
        }
        const message = (e as Error).message;
        const hash = w.session.content_hash;
        const count = (w.prev?.digest_failures?.hash === hash ? w.prev.digest_failures.count : 0) + 1;
        if (count >= 3) {
          digest = { failed: message };
        } else {
          const { file, projectKey } = w.item;
          const entry = w.prev ?? { size: file.size, mtimeMs: file.mtimeMs, project_key: projectKey, hash: null, synced_at: null };
          s.state.files[file.path] = { ...entry, digest_failures: { hash, count } };
          failure = `summary failed: ${message}`;
          waiting++;
          continue;
        }
      }
    }

    if (!(await upload(w, digest))) break;
    for (const sub of subsOf(w)) if (!(await upload(sub))) break;
  }

  // A subagent whose parent is already on the hub and unchanged goes up at once.
  for (const w of fresh.filter((x) => !isMain(x))) {
    if (stopped) break;
    if (w.item.parentKey !== null && mainKeys.has(w.item.parentKey)) continue;
    await upload(w);
  }

  // State pages come last, once this run's summaries are on the hub.
  /** Set once the pages step ran over every tracked project, so the hub may replace what it last heard from this computer. */
  let pagesChecked = false;
  if (remote && !stopped && !opts.session && !opts.docsOnly) {
    const selected = s.cfg.tracked.filter((key) => !opts.project || projectMatches(opts.project, key));
    let needed: string[] | null = null;
    try {
      needed = ((await getStatus(remote)).pages_needed ?? []).filter((key) => selected.includes(key));
    } catch {
      needed = null;
    }
    if (needed !== null) {
      pagesChecked = !opts.project;
      // Pages whose git facts changed are checked even when no session is new.
      const prepared = prepareGitChecks(selected, s.state, { ...resolveDeps, run: opts.run ?? realRunner }, {
        now: now(),
        computer: opts.computer ?? s.cfg.label ?? hostname(),
        aliases: s.cfg.aliases,
      });
      report.git.skipped.push(...prepared.skipped);
      const gitOnly = [...prepared.checks].filter(([key, c]) => c.hash !== s.state.git_checked?.[key] && !needed!.includes(key)).map(([key]) => key);
      if (llm === null) {
        report.pages.left.push(...needed.map((project) => ({ project, reason: 'Claude Code is not installed on this computer' })));
        report.git.skipped.push(...gitOnly.map((project) => ({ project, reason: 'Claude Code is not installed on this computer' })));
      } else {
        report.pages.left.push(
          ...needed.filter((key) => deferred.has(key)).map((project) => ({ project, reason: 'it waits for summaries still owed after re-cleaning' })),
        );
        const pages = await updatePages(remote, llm, [...needed.filter((key) => !deferred.has(key)), ...gitOnly], budget, {
          now: now().toISOString(),
          maxChars: MAX_CHARS,
          onPage: (done, total, key) => opts.onProgress?.({ step: 'page', done, total, project: key }),
          git: prepared.checks,
          gitOnly: new Set(gitOnly),
        });
        report.pages.updated.push(...pages.updated);
        // The hub reads pages.left as pages behind, which a skipped git check is not.
        report.pages.left.push(...pages.left.filter((l) => !gitOnly.includes(l.project)));
        report.git.skipped.push(...pages.left.filter((l) => gitOnly.includes(l.project)));
        report.git.checked.push(...pages.checked);
        for (const key of pages.checked) s.state.git_checked = { ...s.state.git_checked, [key]: prepared.checks.get(key)!.hash };
      }
    }
  }

  report.waiting = {
    count: waiting,
    reason:
      waiting === 0
        ? null
        : (budget.stopped ?? (notInstalled ? 'Claude Code is not installed' : capHit ? `cap of ${SUMMARY_CAP} reached. Run hub sync --all to catch up` : failure)),
  };

  for (const gone of vanishedDocs(s, opts)) {
    if (dryRun) {
      report.wouldDelete.push(gone.ref);
      continue;
    }
    if (stopped) break;
    try {
      await deleteRemote(remote!, { source: 'doc', id: gone.ref.session.slice('doc:'.length) });
    } catch (e) {
      report.errors.push((e as Error).message);
      stopped = true;
      continue;
    }
    delete s.state.files[gone.path];
    report.deleted.push(gone.ref);
  }

  if (opts.docsOnly && !dryRun) saveState(opts.hubDir, s.state);
  else if (!dryRun) {
    // Keep forcing a full pass until one finishes cleanly.
    if (!opts.project && !opts.session && report.errors.length === 0) s.state.fingerprint = s.fingerprint;
    if (report.waiting.count > 0) s.state.last_waiting = { ...report.waiting, at: now().toISOString() };
    else delete s.state.last_waiting;
    saveState(opts.hubDir, s.state);
    try {
      await reportSyncRun(remote!, {
        finished_at: now().toISOString(),
        uploaded: report.uploaded.length,
        unchanged: report.unchanged,
        errors: report.errors.length,
        ...(pagesChecked ? { pages_left: report.pages.left } : {}),
      });
    } catch (e) {
      report.reportError = (e as Error).message;
    }
  }
  return report;
}

export interface ProjectRow {
  key: string;
  /** Main sessions per tool. */
  sessions: Record<string, number>;
  last_activity: string;
  tracked: boolean;
  last_synced: string | null;
}

export function listProjects(opts: Pick<SyncOptions, 'home' | 'hubDir' | 'adapters' | 'git' | 'exists'>): ProjectRow[] {
  const s = scan(opts);
  const rows = new Map<string, ProjectRow>();
  for (const item of s.items) {
    if (item.file.parent !== null) continue;
    const row =
      rows.get(item.projectKey) ??
      ({ key: item.projectKey, sessions: {}, last_activity: '', tracked: s.cfg.tracked.includes(item.projectKey), last_synced: null } as ProjectRow);
    row.sessions[item.file.source] = (row.sessions[item.file.source] ?? 0) + 1;
    const activity = new Date(item.file.mtimeMs).toISOString();
    if (activity > row.last_activity) row.last_activity = activity;
    const synced = s.state.files[item.file.path]?.synced_at ?? null;
    if (synced && (!row.last_synced || synced > row.last_synced)) row.last_synced = synced;
    rows.set(item.projectKey, row);
  }
  return [...rows.values()];
}
