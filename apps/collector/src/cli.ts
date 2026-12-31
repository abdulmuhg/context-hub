import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { parseArgs, styleText } from 'node:util';
import {
  antigravityAutoOff,
  antigravityAutoOn,
  antigravityAutoStatus,
  appendLog,
  autoOff,
  autoOn,
  autoStatus,
  hookCommand,
  lastDocsRun,
  lastLogLine,
  runAutoChild,
  runDocsTimer,
} from './auto.js';
import { antigravityInstalled, antigravityMcpRow, runClaudeCommand, summariesRow, type Mark } from './checks.js';
import { ANTIGRAVITY_SKILLS, SLASH_COMMANDS } from './commands.js';
import { isTrigger, TRIGGERS, type Effort, type Level, type Llm, type Trigger } from '@context-hub/core';
import {
  antigravityModelOf,
  DEFAULT_SUMMARY_EFFORT,
  DEFAULT_SUMMARY_MODEL,
  loadConfig,
  loadPersonal,
  loadState,
  loadToken,
  saveConfig,
  savePersonal,
  saveToken,
  type Config,
  type SummaryProvider,
} from './config.js';
import { GEMINI_PROJECT, importGemini } from './gemini.js';
import { HUB_VERSION } from './version.js';
import { LOCK_FILE, RERUN_FILE, releaseLock, startLockHeartbeat, waitForLock, type Held } from './lock.js';
import { Fail, friendlyMessage } from './errors.js';
import { setupCase } from './setup.js';
import { runResummarize } from './resummarize.js';
import { NO_CHECKOUT } from './git-check.js';
import type { CommandRunner } from './git-facts.js';
import { applyOverrides, NOTES_PREFIX, projectMatches, realGit, resolveProjectKey, type GitRunner } from './project.js';
import { buildLlm, listProjects, runSync, type ProjectRow, type SyncProgress, type SyncReport } from './sync.js';
import { updateHub, type UpdateResult } from './update.js';
import { deleteRemote, exchangeDeviceCode, getStatus, requestConnectCode, sendHeartbeat, type Remote } from './upload.js';
import {
  DOCS_MINUTES,
  docsTimerOff,
  docsTimerOn,
  docsTimerScheduled,
  heartbeatOff,
  heartbeatOn,
  heartbeatScheduled,
  type ScheduleEnv,
  type ScheduleRunner,
} from './schedule.js';

export interface Io {
  home: string;
  hubDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  ask: (question: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  /** Writes the summaries. Left out, Claude Code on this computer is used. Tests pass a fake. */
  llm?: Llm | null;
  git?: GitRunner;
  /** The folder the command was run in; `hub sync` remembers it as the project's checkout. */
  cwd?: string;
  /** Runs git and gh to check pages against git. Tests pass a fake. */
  runCommand?: CommandRunner;
  exists?: (path: string) => boolean;
  hostname?: () => string;
  /** True when stdin and stdout are a terminal, so it is safe to ask questions. */
  interactive?: boolean;
  /** True when out and err both go to a terminal that shows colours. */
  color?: boolean;
  /** Rewrites one status line in place; an empty line clears it. Only set for a terminal. */
  progress?: (line: string) => void;
  /** For `hub auto` and `hub sync --auto`: the node binary and the running hub script. */
  execPath?: string;
  bundlePath?: string;
  spawn?: typeof spawn;
  /** For `hub doctor`: runs `claude` with these arguments (`mcp list`, `auth status --json`). found is false when Claude Code is not installed. */
  runClaude?: (args: string[]) => { found: boolean; output: string };
  /** For `hub doctor` and `hub setup`: runs `agy` with these arguments. */
  runAntigravity?: (args: string[]) => { found: boolean; output: string };
  /** Runs the handler if the person presses Ctrl+C, and returns a function that stops listening. Only set for a terminal. */
  onInterrupt?: (handler: () => void) => () => void;
  /** Waits this many ms. Left out, a real timer. Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock for the sync lock. Left out, the real time. Tests pass a fake. */
  now?: () => Date;
  /** For the timers that `hub auto` and `hub docs auto` set up: the OS, and a runner for schtasks, launchctl or crontab. Tests pass fakes. */
  platform?: NodeJS.Platform;
  runSchedule?: ScheduleRunner;
}

/** Starts `hub sync --auto-child` detached, so the caller is never delayed. */
function spawnAutoChild(io: Io): void {
  const child = (io.spawn ?? spawn)(io.execPath ?? process.execPath, [bundleOf(io), 'sync', '--auto-child'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on?.('error', () => {});
  child.unref();
}

/** A session that ended while this command held the sync lock left its sync to whoever held it. */
function startMissedSync(io: Io): void {
  if (existsSync(join(io.hubDir, RERUN_FILE)) && !existsSync(join(io.hubDir, LOCK_FILE))) spawnAutoChild(io);
}

const USAGE = `Usage: hub <command>

  login [--url URL] [--name NAME]      connect this computer with a code from the dashboard
  sync                                 upload your tracked projects (asks about new ones)
  auto on | off | status               sync automatically when a Claude Code or Antigravity session ends,
                                       and tell the hub every hour that this computer is on
  doctor                               check that this computer is set up and connected
  setup --url URL [--code CODE]        set up this computer (run by the installer)

Advanced:
  init [--url URL] [--token TOKEN]     save the server address and upload token
  projects                             list projects found on this PC
  track <project> | untrack <project>  choose which projects are uploaded
  skip <session> | unskip <session>    exclude one session (<source>:<id>)
  alias <from> <to>                    merge or rename a project key
  assign <session> <project>           set the project of one session
  sync [--project P] [--session S] [--dry-run] [--all] [--trigger T]   (--project narrows tracked projects; --all lifts the cap on summaries;
                                       --trigger names what started it on the dashboard: terminal, slash, auto or other)
  sync | resummarize ... [--provider P] [--model M]   use this summary tool and model for this run only, settings unchanged
  summaries [model <id> | effort <level>]   show or change how this computer writes summaries
  summaries antigravity-model <name>   the model Antigravity uses (with provider antigravity, or auto's fallback)
  summaries provider <claude-code|auto|antigravity>  which local CLI writes summaries (default claude-code)
  resummarize [<project>] [--all] [--model-not ID]   rewrite older summaries with this computer's model
  forget <project> | forget --session <source>:<id>
  status                               ask the server for its status
  ping                                 tell the hub this computer is on, and update hub (what the hourly heartbeat runs)
  update [on | off | status]           update hub now, or choose whether the heartbeat does it (default on)
  connect                              get a one-time code to sign claude.ai in to the hub
  install-commands [--dir PATH]        write Claude Code commands and Antigravity skills
  personal add <label> | list | remove <label> | level <card|list|label> <level>
  docs [list]                          list the folders of notes uploaded as documents
  docs add <folder> [--project P] [--as LABEL] [--exclude a,b]
                                       upload a folder's Markdown files with its tracked project
                                       (--project notes:NAME files them under a project of their own;
                                       a * in --exclude stands for any characters: "*-transcript.md")
  docs remove <label|folder>           stop uploading a folder (uploaded copies stay)
  docs auto on | off | status          upload changed notes every ${DOCS_MINUTES} minutes, without writing summaries
  import gemini <file|folder> [--project P]
                                       take in a Google Takeout export of Gemini chats (MyActivity.json);
                                       they upload with the next hub sync, to local:gemini unless P is named`;

const LEVELS: Level[] = ['off', 'warn', 'partial', 'full'];
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const PROVIDERS: SummaryProvider[] = ['auto', 'claude-code', 'antigravity'];
const SESSION_KEY = /^(claude-code|codex|antigravity|gemini):.+$/;

/**
 * This computer's summary settings with `--provider` and `--model` applied for one run. `--model` names the
 * Antigravity model when the run uses Antigravity only, and the Claude Code model otherwise.
 */
export function runSummaries(summaries: Config['summaries'], provider: string | undefined, model: string | undefined): NonNullable<Config['summaries']> {
  if (provider !== undefined && !PROVIDERS.includes(provider as SummaryProvider)) {
    throw new Fail(`Provider must be one of: ${PROVIDERS.join(', ')}.`);
  }
  if (model !== undefined && model.trim() === '') throw new Fail('--model needs a model name.');
  const out = { ...summaries, ...(provider !== undefined ? { provider: provider as SummaryProvider } : {}) };
  if (model !== undefined) {
    if (out.provider === 'antigravity') out.antigravity_model = model;
    else out.model = model;
  }
  return out;
}

/** The summary writer for one run when `--provider` or `--model` is given; undefined when neither is. */
function runLlm(io: Io, provider: string | undefined, model: string | undefined): { llm: Llm | null } | undefined {
  if (provider === undefined && model === undefined) return undefined;
  const cfg = loadConfig(io.hubDir);
  return { llm: buildLlm({ ...cfg, summaries: runSummaries(cfg.summaries, provider, model) }, io.home) };
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new Fail(`Missing ${what}.\n\n${USAGE}`);
  return value;
}

// Only `forget` may name a saved note, which has no local file, or a document.
function sessionKey(value: string | undefined, allowNote = false): string {
  const v = need(value, 'session');
  if (!SESSION_KEY.test(v) && !(allowNote && /^(note|doc):.+$/.test(v))) throw new Fail(`A session is written as <source>:<id>, for example claude-code:1234. Got "${v}".`);
  return v;
}

function update(io: Io, change: (cfg: Config) => void): void {
  const cfg = loadConfig(io.hubDir);
  change(cfg);
  saveConfig(io.hubDir, cfg);
}

export function scanOpts(io: Io) {
  return { home: io.home, hubDir: io.hubDir, git: io.git, exists: io.exists };
}

function remote(io: Io): Remote {
  const cfg = loadConfig(io.hubDir);
  const token = loadToken(io.hubDir);
  if (!cfg.server_url || !token) throw new Fail('No server address or upload token. Run `hub init` first.');
  return { url: cfg.server_url, token, fetchImpl: io.fetchImpl, trigger: triggerOf(io) };
}

/** Who started this run when it does not say: a person at a terminal, or something without one. */
function triggerOf(io: Io, given?: string): Trigger {
  if (given === undefined) return io.interactive ? 'terminal' : 'other';
  if (!isTrigger(given)) throw new Fail(`--trigger must be one of: ${TRIGGERS.join(', ')}`);
  return given;
}

const NEVER_OFFERED = 'unfiled';

export function mainSessions(row: ProjectRow): number {
  return Object.values(row.sessions).reduce((a, b) => a + b, 0);
}

/** Projects with sessions on this computer that are neither tracked nor declined. */
export function newProjects(rows: ProjectRow[], cfg: Config): ProjectRow[] {
  return rows.filter(
    (r) => r.key !== NEVER_OFFERED && !cfg.tracked.includes(r.key) && !cfg.declined.includes(r.key) && mainSessions(r) > 0,
  );
}

export function shortName(key: string): string {
  return key.split(/[/\\]/).filter(Boolean).pop() ?? key;
}

function displayName(key: string): string {
  const name = shortName(key);
  return name === key ? key : `${name} — ${key}`;
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** What each step of a sync is called on the progress line. */
const PROGRESS_STEP: Record<SyncProgress['step'], string> = {
  read: 'Reading',
  owed: 'Summarizing owed',
  summarize: 'Summarizing',
  upload: 'Uploading',
  page: 'Updating project page',
};

type Style = Parameters<typeof styleText>[0];

const MARK_STYLE: Record<Mark, Style> = { '✓': 'green', '!': 'yellow', '✗': 'red', '–': 'dim' };

function paint(io: Io, style: Style, text: string): string {
  return io.color ? styleText(style, text, { validateStream: false }) : text;
}

function marked(io: Io, mark: Mark, text: string): string {
  return `${paint(io, MARK_STYLE[mark], mark)} ${text}`;
}

/** What a sync did: details indented, anything that needs a look marked, and the verdict last, next to the prompt. */
function printReport(io: Io, report: SyncReport, dryRun: boolean): void {
  const note = (text: string): void => io.out(`  ${text}`);
  const warn = (text: string): void => io.out(marked(io, '!', text));

  const perProject = new Map<string, number>();
  for (const ref of dryRun ? report.wouldUpload : report.uploaded) perProject.set(ref.project, (perProject.get(ref.project) ?? 0) + 1);
  if (perProject.size > 0) {
    const width = Math.max(...[...perProject.keys()].map((k) => k.length));
    const countWidth = String(Math.max(...perProject.values())).length;
    note('By project:');
    for (const [project, n] of [...perProject].sort(([, a], [, b]) => b - a)) {
      note(`  ${project.padEnd(width)}  ${String(n).padStart(countWidth)}`);
    }
  }
  if (dryRun && report.wouldSummarize.length > 0) note(`Would summarize ${plural(report.wouldSummarize.length, 'session')}`);
  if (!dryRun && report.summarized.length > 0) note(`${report.summarized.length} ${report.summarized.length === 1 ? 'summary' : 'summaries'} written`);
  if (report.git.checked.length > 0) note(`Checked against git: ${plural(report.git.checked.length, 'project')}`);
  const gone = dryRun ? report.wouldDelete : report.deleted;
  if (gone.length > 0) note(`${dryRun ? 'Would remove' : 'Removed'} ${plural(gone.length, 'document')} whose file is gone:`);
  for (const ref of gone) note(`  ${ref.session}`);
  const secrets = Object.entries(report.secrets);
  if (secrets.length > 0) note(`Secrets stripped: ${secrets.map(([t, n]) => `${t} ${n}`).join(', ')}`);
  for (const p of report.personal) note(`Personal data: ${p.type} x${p.count} in ${p.session}`);

  for (const w of report.warnings) {
    const found: [number, string][] = [[w.bad_lines, 'unreadable line'], [w.unknown_records, 'unknown record'], [w.dropped_blocks, 'dropped block']];
    warn(`Warning: ${w.session}: ${found.filter(([n]) => n > 0).map(([n, word]) => plural(n, word)).join(', ')}`);
  }
  // Most projects have no checkout here until a session or a sync from inside one records it, so that reason is not news.
  const notChecked = report.git.skipped.filter((s) => s.reason !== NO_CHECKOUT);
  if (notChecked.length > 0) {
    warn('Not checked against git:');
    for (const s of notChecked) note(`  ${shortName(s.project)}: ${s.reason}`);
  }
  if (report.pages.left.length > 0) warn(`${plural(report.pages.left.length, 'page')} left for the next sync`);
  if (report.waiting.count > 0) warn(`${plural(report.waiting.count, 'session')} waiting${report.waiting.reason ? `: ${report.waiting.reason}` : ''}`);
  for (const e of report.errors) io.err(marked(io, '✗', `Error: ${e}`));
  if (report.reportError) {
    io.err(marked(io, '!', `Note: could not report this run to the server (${report.reportError}). The sync itself is unaffected.`));
  }

  printVerdict(io, report, dryRun);
}

function printVerdict(io: Io, report: SyncReport, dryRun: boolean): void {
  const list = dryRun ? report.wouldUpload : report.uploaded;
  const docs = list.filter((ref) => ref.session.startsWith('doc:')).length;
  const sessions = list.length - docs;
  const what = [sessions > 0 && plural(sessions, 'session'), docs > 0 && plural(docs, 'document')].filter(Boolean).join(' and ');
  const tracked = loadConfig(io.hubDir).tracked.length;
  const totals = `${report.unchanged} unchanged, ${plural(tracked, 'project')} tracked`;
  const line = (text: string, after: string): string => `${paint(io, 'bold', text)} ${paint(io, 'dim', after)}`;

  if (report.errors.length > 0) {
    const text = `${dryRun ? 'Dry run' : 'Sync'} finished with ${plural(report.errors.length, 'error')}`;
    io.err(marked(io, '✗', line(text, `(${list.length} ${dryRun ? 'to upload' : 'uploaded'}, ${totals})`)));
  } else if (dryRun) {
    io.out(line(`Would upload ${what || 'nothing'}`, `(${totals})`));
  } else if (list.length > 0) {
    io.out(marked(io, '✓', line(`Uploaded ${what}`, `(${totals})`)));
  } else if (report.waiting.count > 0) {
    io.out(marked(io, '!', line(`Nothing uploaded yet, ${plural(report.waiting.count, 'session')} waiting`, `(${totals})`)));
  } else if (tracked === 0 && report.unchanged === 0) {
    io.out(marked(io, '!', line('Nothing uploaded: no projects tracked yet.', 'Choose one with: hub track <project>')));
  } else {
    io.out(marked(io, '✓', line('Up to date, nothing new to upload', `(${totals})`)));
  }
}

async function personal(io: Io, args: string[]): Promise<void> {
  const [sub, a, b] = args;
  const entries = loadPersonal(io.hubDir);
  switch (sub) {
    case 'add': {
      const label = need(a, 'label');
      if (entries.some((e) => e.label === label)) throw new Fail(`"${label}" is already in the list. Remove it first.`);
      const value = (await io.ask(`Value for "${label}" (stays on this PC): `)).trim();
      if (value === '') throw new Fail('No value entered. Nothing saved.');
      savePersonal(io.hubDir, [...entries, { label, value }]);
      io.out(`Saved "${label}".`);
      return;
    }
    case 'list': {
      const cfg = loadConfig(io.hubDir);
      io.out(`card: ${cfg.personal.card}`);
      io.out(`list: ${cfg.personal.list}`);
      for (const e of entries) io.out(`  ${e.label}: ${e.level ?? `${cfg.personal.list} (from list)`}`);
      return;
    }
    case 'remove': {
      const label = need(a, 'label');
      if (!entries.some((e) => e.label === label)) throw new Fail(`No entry called "${label}".`);
      savePersonal(io.hubDir, entries.filter((e) => e.label !== label));
      io.out(`Removed "${label}".`);
      return;
    }
    case 'level': {
      const target = need(a, 'card, list or a label');
      const level = need(b, 'level') as Level;
      if (!LEVELS.includes(level)) throw new Fail(`Level must be one of: ${LEVELS.join(', ')}.`);
      if (target === 'card' || target === 'list') {
        update(io, (cfg) => {
          cfg.personal[target] = level;
        });
      } else {
        if (!entries.some((e) => e.label === target)) throw new Fail(`No entry called "${target}".`);
        savePersonal(io.hubDir, entries.map((e) => (e.label === target ? { ...e, level } : e)));
      }
      io.out(`${target}: ${level}`);
      return;
    }
    default:
      throw new Fail(USAGE);
  }
}

function importCase(io: Io, args: string[]): number {
  const { values, positionals } = parseArgs({ args, options: { project: { type: 'string' } }, allowPositionals: true });
  if (positionals[0] !== 'gemini') throw new Fail(USAGE);
  const path = resolve(need(positionals[1], 'export file or folder'));
  const cfg = loadConfig(io.hubDir);
  let project = GEMINI_PROJECT;
  if (values.project !== undefined) {
    const matches = cfg.tracked.filter((k) => projectMatches(values.project!, k));
    // Tracking uploads every session of a project, so an import must never switch it on for a code project.
    if (matches.length !== 1) {
      const why = matches.length === 0 ? `No tracked project matches "${values.project}".` : `"${values.project}" matches more than one tracked project.`;
      throw new Fail(`${why} Leave out --project to use ${GEMINI_PROJECT}, or track the project first.`);
    }
    project = matches[0]!;
  }
  const r = importGemini(path, io.hubDir, project);
  if (project === GEMINI_PROJECT && !cfg.tracked.includes(project)) {
    cfg.tracked.push(project);
    cfg.declined = cfg.declined.filter((k) => k !== project);
    saveConfig(io.hubDir, cfg);
    io.out(`Tracking ${project}, which holds only imported Gemini chats.`);
  }
  io.out(`Read ${plural(r.prompts, 'prompt')} from ${r.file}: ${plural(r.chats, 'chat')} (${r.created} new, ${r.updated} changed, ${r.unchanged} unchanged).`);
  if (r.grouped > 0) io.out(`${plural(r.grouped, 'chat')} had no conversation link, so prompts less than an hour apart were put together.`);
  if (r.noReply > 0) io.out(`${plural(r.noReply, 'prompt')} came without Gemini's reply; the export left it out.`);
  if (r.skipped > 0) io.out(`Left out ${plural(r.skipped, 'record')} with no prompt, such as feedback or settings.`);
  io.out(r.created + r.updated > 0 ? `Run \`hub sync\` to upload them to ${project}.` : 'Nothing new to upload.');
  return 0;
}

/** The project a folder of notes belongs to: the one named, or the git repo the folder is in. */
function docsProject(io: Io, folder: string, named: string | undefined): string {
  if (named?.startsWith(NOTES_PREFIX)) {
    const name = named.slice(NOTES_PREFIX.length);
    if (name.trim() !== name || name === '' || /[#/\\]/.test(name)) {
      throw new Fail(`"${named}" cannot name a project: write a name after ${NOTES_PREFIX}, without #, / or \\.`);
    }
    return named;
  }
  const cfg = loadConfig(io.hubDir);
  if (named !== undefined) {
    const keys = [...new Set([...listProjects(scanOpts(io)).map((r) => r.key), ...cfg.tracked])];
    const matches = keys.filter((k) => projectMatches(named, k));
    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0 && (named.includes('/') || named.startsWith('local:'))) return named;
    const why = matches.length === 0 ? `No project matches "${named}".` : `"${named}" matches more than one project.`;
    throw new Fail(`${why} Pass a full key, one of:\n${(matches.length ? matches : keys).map((k) => `  ${k}`).join('\n')}`);
  }
  const git = io.git ?? realGit;
  if (git(folder, ['rev-parse', '--show-toplevel']) === null) {
    throw new Fail(`${folder} is not inside a git repo, so its project is unknown. Name it with --project.`);
  }
  const key = resolveProjectKey({ cwd: folder, remoteHint: null, pathHints: [] }, { git, exists: io.exists ?? existsSync });
  return applyOverrides(key, '', cfg);
}

async function docsAutoCase(io: Io, sub: string | undefined): Promise<number> {
  if (sub === 'on') {
    if (loadConfig(io.hubDir).docs.length === 0) throw new Fail('No document folders yet. Add one first with: hub docs add <folder>');
    const failed = startDocsTimer(io);
    if (failed !== null) throw new Fail(`Couldn't set up the timed upload of notes: ${failed}`);
    io.out(`Every ${DOCS_MINUTES} minutes, hub uploads the notes that changed in your document folders.`);
    return 0;
  }
  if (sub === 'off') {
    io.out(docsTimerOff(scheduleEnv(io)) ? 'Timed upload of notes is off.' : 'Timed upload of notes was not on.');
    return 0;
  }
  if (sub === 'status') {
    io.out(docsTimerScheduled(scheduleEnv(io)) ? `Timed upload of notes: every ${DOCS_MINUTES} minutes.` : 'Timed upload of notes: off.');
    const last = lastDocsRun(io.hubDir);
    io.out(last ? `Last run: ${last}` : 'No timed run yet.');
    return 0;
  }
  // What the timer itself runs.
  if (sub === 'run') {
    await runDocsTimer({ ...scanOpts(io), fetchImpl: io.fetchImpl, ...(io.now ? { now: io.now } : {}) });
    startMissedSync(io);
    return 0;
  }
  throw new Fail('Usage: hub docs auto on | off | status');
}

async function docsCase(io: Io, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'auto') return docsAutoCase(io, rest[0]);
  if (sub === undefined || sub === 'list') {
    const { docs } = loadConfig(io.hubDir);
    if (docs.length === 0) io.out('No document folders. Add one with: hub docs add <folder>');
    for (const f of docs) {
      io.out(`${f.label}  ${f.path}  -> ${f.project}${f.exclude.length ? `  (leaving out ${f.exclude.join(', ')})` : ''}`);
    }
    return 0;
  }
  if (sub === 'add') {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { project: { type: 'string' }, as: { type: 'string' }, exclude: { type: 'string' } },
      allowPositionals: true,
    });
    const path = resolve(need(positionals[0], 'folder'));
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new Fail(`${path} is not a folder.`);
    const project = docsProject(io, path, values.project);
    const label = (values.as ?? basename(path)).trim();
    if (label === '' || /[#/\\]/.test(label)) throw new Fail(`"${label}" cannot name a folder: leave out #, / and \\.`);
    const exclude = (values.exclude ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const cfg = loadConfig(io.hubDir);
    // Tracking uploads every session of the project, so adding notes must never switch it on. A project
    // of notes has no sessions, so there it is safe.
    const notesOnly = project.startsWith(NOTES_PREFIX);
    if (!notesOnly && !cfg.tracked.includes(project)) {
      throw new Fail(`${project} is not tracked. Documents upload only with a tracked project, and tracking also uploads its sessions. Run \`hub track ${project}\` first if you want both.`);
    }
    if (cfg.docs.some((f) => f.path === path)) throw new Fail(`${path} is already added. Remove it first to change it.`);
    // A file under two folders would get two ids and swap between them on every sync.
    const overlap = cfg.docs.find((f) => path.startsWith(f.path + sep) || f.path.startsWith(path + sep));
    if (overlap) throw new Fail(`${path} overlaps ${overlap.path}, which is already added. Remove one, or leave the inner folder out with --exclude.`);
    if (cfg.docs.some((f) => f.project === project && f.label === label)) {
      throw new Fail(`${project} already has a folder called "${label}". Choose another with --as.`);
    }
    cfg.docs.push({ project, path, label, exclude });
    if (notesOnly) {
      cfg.tracked = [...new Set([...cfg.tracked, project])];
      cfg.declined = cfg.declined.filter((k) => k !== project);
    }
    saveConfig(io.hubDir, cfg);
    io.out(`Added ${path} as "${label}" for ${project}. Its Markdown files upload with the next hub sync.`);
    return 0;
  }
  if (sub === 'remove') {
    const wanted = need(rest[0], 'folder or label');
    const cfg = loadConfig(io.hubDir);
    const keep = cfg.docs.filter((f) => f.label !== wanted && f.path !== resolve(wanted));
    if (keep.length === cfg.docs.length) throw new Fail(`No document folder called "${wanted}". See hub docs list.`);
    if (cfg.docs.length - keep.length > 1) throw new Fail(`"${wanted}" names more than one folder. Pass the folder path instead.`);
    cfg.docs = keep;
    saveConfig(io.hubDir, cfg);
    io.out(`No longer uploading ${wanted}. Documents already uploaded stay on the server; remove one with hub forget --session doc:<id>.`);
    return 0;
  }
  throw new Fail(USAGE);
}

const trimUrl = (u: string): string => u.trim().replace(/\/+$/, '');

/**
 * Swaps a dashboard code for a token and saves it with the hub's name for this computer. Nothing is
 * saved when the exchange fails. The computer's current token goes along only when it is for the
 * same hub, so the hub can retire it.
 */
export async function connectWithCode(
  io: Io,
  url: string,
  code: string,
  name: string,
): Promise<{ label: string; previousUrl: string | null }> {
  const saved = loadConfig(io.hubDir).server_url;
  const sameHub = Boolean(saved) && trimUrl(saved) === trimUrl(url);
  const old = sameHub ? loadToken(io.hubDir) : null;
  const { token, label } = await exchangeDeviceCode(url, code, name, io.fetchImpl, old ?? undefined);
  update(io, (cfg) => {
    cfg.server_url = url;
    cfg.label = label;
  });
  saveToken(io.hubDir, token);
  return { label, previousUrl: saved && !sameHub ? saved : null };
}

function bundleOf(io: Io): string {
  return io.bundlePath ?? resolve(process.argv[1] ?? '');
}

export function scheduleEnv(io: Io): ScheduleEnv {
  return { platform: io.platform ?? process.platform, home: io.home, hubDir: io.hubDir, ...(io.runSchedule ? { run: io.runSchedule } : {}) };
}

/** Sets up the hourly heartbeat. Returns null when it is on, or what went wrong. */
export function startHeartbeat(io: Io): string | null {
  try {
    heartbeatOn(scheduleEnv(io), io.execPath ?? process.execPath, bundleOf(io));
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Sets up the timed upload of notes. Returns null when it is on, or what went wrong. */
export function startDocsTimer(io: Io): string | null {
  try {
    docsTimerOn(scheduleEnv(io), io.execPath ?? process.execPath, bundleOf(io));
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

function autoCase(io: Io, sub: string | undefined): number {
  const settings = join(io.home, '.claude', 'settings.json');
  const agyHooks = join(io.home, '.gemini', 'config', 'hooks.json');
  const hasAgy = antigravityInstalled(io);
  const log = join(io.hubDir, 'auto.log');
  if (sub === 'on') {
    const command = hookCommand(io.execPath ?? process.execPath, bundleOf(io));
    const { changed } = autoOn(settings, command);
    const agyChanged = hasAgy ? antigravityAutoOn(agyHooks, hookCommand(io.execPath ?? process.execPath, bundleOf(io), 'antigravity')).changed : false;
    const anyChanged = changed || agyChanged;
    const tools = hasAgy ? 'Claude Code or Antigravity' : 'Claude Code';
    io.out(anyChanged ? `Automatic sync is on. When a ${tools} session ends, hub syncs your tracked projects in the background.` : 'Automatic sync was already on.');
    const failed = startHeartbeat(io);
    if (failed === null) io.out('Every hour, hub also tells the hub this computer is on, so the dashboard can tell idle from switched off.');
    else io.err(`Couldn't set up the hourly heartbeat (${failed}). Automatic sync still works.`);
    io.out(`Log: ${log}`);
    return 0;
  }
  if (sub === 'off') {
    const { removed } = autoOff(settings);
    const agyRemoved = existsSync(agyHooks) ? antigravityAutoOff(agyHooks).removed : 0;
    const beat = heartbeatOff(scheduleEnv(io));
    io.out(removed + agyRemoved > 0 || beat ? 'Automatic sync is off.' : 'Automatic sync was not on.');
    return 0;
  }
  if (sub === 'status') {
    const claude = autoStatus(settings, log);
    const agy = hasAgy || existsSync(agyHooks) ? antigravityAutoStatus(agyHooks, log) : { on: false, lastLine: claude.lastLine };
    const on = claude.on || agy.on;
    io.out(on ? 'Automatic sync is on.' : 'Automatic sync is off.');
    if (on && (hasAgy || agy.on)) {
      const enabled = [claude.on && 'Claude Code', agy.on && 'Antigravity'].filter(Boolean).join(', ');
      io.out(`Hooks: ${enabled}`);
    }
    io.out(heartbeatScheduled(scheduleEnv(io)) ? 'Heartbeat: every hour.' : 'Heartbeat: off.');
    const lastLine = claude.lastLine ?? agy.lastLine;
    io.out(lastLine ? `Last run: ${lastLine}` : 'No automatic run yet.');
    return 0;
  }
  throw new Fail('Usage: hub auto on | off | status');
}

const updateLog = (io: Io): string => join(io.hubDir, 'update.log');
const updateFailed = (io: Io): boolean => /^\S+ error /.test(lastLogLine(updateLog(io)) ?? '');

/** Updates the hub command and logs the outcome when there is one to tell. Throws what went wrong. */
async function updateAndLog(io: Io): Promise<UpdateResult> {
  const now = io.now ?? (() => new Date());
  const { url } = remote(io);
  let result: UpdateResult;
  try {
    result = await updateHub({
      home: io.home,
      hubDir: io.hubDir,
      serverUrl: url,
      bundlePath: bundleOf(io),
      nodePath: io.execPath ?? process.execPath,
      fetchImpl: io.fetchImpl,
      now,
    });
  } catch (e) {
    appendLog(updateLog(io), `${now().toISOString()} error ${(e as Error).message}`);
    throw e;
  }
  if (result.status === 'updated') {
    appendLog(updateLog(io), `${now().toISOString()} ok updated to ${result.version}${result.warning ? `, but ${result.warning}` : ''}`);
    startMissedSync(io);
  } else if (result.status === 'current' && updateFailed(io)) {
    appendLog(updateLog(io), `${now().toISOString()} ok already current`);
  }
  return result;
}

async function updateCase(io: Io, sub: string | undefined): Promise<number> {
  if (sub === undefined) {
    const result = await updateAndLog(io);
    if (result.status === 'skipped') throw new Fail(result.reason);
    io.out(marked(io, '✓', result.status === 'current' ? 'hub is already the version your hub serves.' : `Updated hub to ${result.version}.`));
    if (result.status === 'updated' && result.warning) io.err(marked(io, '!', `Updated, but ${result.warning}`));
    return 0;
  }
  if (sub === 'on' || sub === 'off') {
    update(io, (cfg) => {
      cfg.auto_update = sub === 'on';
    });
  } else if (sub !== 'status') throw new Fail('Usage: hub update [on | off | status]');
  if (loadConfig(io.hubDir).auto_update === false) io.out('Automatic updates are off.');
  else if (heartbeatScheduled(scheduleEnv(io))) io.out('Automatic updates are on, checked every hour with the heartbeat.');
  else io.out('Automatic updates wait for the hourly heartbeat, which is off. Turn it on with: hub auto on');
  if (sub === 'status') {
    const last = lastLogLine(updateLog(io));
    io.out(last ? `Last update: ${last}` : 'No update yet.');
  }
  return 0;
}

async function offerNewProjects(io: Io): Promise<void> {
  const fresh = newProjects(listProjects(scanOpts(io)), loadConfig(io.hubDir));
  if (fresh.length === 0) return;
  if (!io.interactive) {
    const names = fresh.slice(0, 5).map((r) => shortName(r.key));
    const more = fresh.length > 5 ? `, and ${fresh.length - 5} more` : '';
    io.out(`${plural(fresh.length, 'new project')} not uploaded: ${names.join(', ')}${more}. Run hub sync in a terminal to choose.`);
    return;
  }
  const added: string[] = [];
  const skipped: string[] = [];
  for (const r of fresh) {
    const n = mainSessions(r);
    const answer = (await io.ask(`New project "${displayName(r.key)}" (${plural(n, 'session')}). Upload it to the hub? [y/N] `)).trim().toLowerCase();
    update(io, (cfg) => {
      if (answer === 'y') {
        if (!cfg.tracked.includes(r.key)) cfg.tracked.push(r.key);
      } else if (!cfg.declined.includes(r.key)) cfg.declined.push(r.key);
    });
    (answer === 'y' ? added : skipped).push(shortName(r.key));
  }
  if (added.length > 0) io.out(`Will upload: ${added.join(', ')}.`);
  if (skipped.length > 0) {
    const how = skipped.length === 1 ? `hub track ${skipped[0]}` : 'hub track <name>';
    io.out(`Not uploading: ${skipped.join(', ')}. Add it later with: ${how}`);
  }
}

async function dispatch(argv: string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'init': {
      const { values } = parseArgs({ args: rest, options: { url: { type: 'string' }, token: { type: 'string' } } });
      const url = (values.url ?? (await io.ask('Server address (https://...): '))).trim();
      if (!/^https?:\/\//i.test(url)) throw new Fail('The server address must start with http:// or https://');
      const token = (values.token ?? (await io.ask('Upload token: '))).trim();
      if (token === '') throw new Fail('No token entered. Nothing saved.');
      update(io, (cfg) => {
        cfg.server_url = url;
      });
      saveToken(io.hubDir, token);
      io.out(`Saved. Files are in ${io.hubDir}`);
      return 0;
    }
    case 'projects': {
      const rows = listProjects(scanOpts(io)).sort((x, y) => y.last_activity.localeCompare(x.last_activity));
      for (const r of rows) {
        const counts = Object.entries(r.sessions).map(([s, n]) => `${s}: ${n}`).join(', ');
        io.out(`${r.tracked ? '[x]' : '[ ]'} ${r.key}  ${counts}  last activity ${r.last_activity.slice(0, 10)}  synced ${r.last_synced?.slice(0, 10) ?? 'never'}`);
      }
      if (rows.length === 0) io.out('No AI tool history found on this PC.');
      return 0;
    }
    case 'track':
    case 'untrack': {
      const input = need(rest[0], 'project');
      if (command === 'untrack') {
        update(io, (cfg) => {
          for (const k of cfg.tracked.filter((k) => projectMatches(input, k))) {
            if (!cfg.declined.includes(k)) cfg.declined.push(k);
          }
          cfg.tracked = cfg.tracked.filter((k) => !projectMatches(input, k));
        });
        io.out(`No longer tracking ${input}. Nothing was deleted from the server.`);
        return 0;
      }
      const keys = listProjects(scanOpts(io)).map((r) => r.key);
      const matches = keys.filter((k) => projectMatches(input, k));
      if (matches.length !== 1) {
        const why = matches.length === 0 ? `No project matches "${input}".` : `"${input}" matches more than one project.`;
        throw new Fail(`${why} Projects on this PC:\n${(matches.length ? matches : keys).map((k) => `  ${k}`).join('\n')}`);
      }
      update(io, (cfg) => {
        if (!cfg.tracked.includes(matches[0])) cfg.tracked.push(matches[0]);
        cfg.declined = cfg.declined.filter((k) => k !== matches[0]);
      });
      io.out(`Tracking ${matches[0]}. Run \`hub sync\` to upload it.`);
      return 0;
    }
    case 'skip':
    case 'unskip': {
      const key = sessionKey(rest[0]);
      update(io, (cfg) => {
        cfg.skipped = cfg.skipped.filter((k) => k !== key);
        if (command === 'skip') cfg.skipped.push(key);
      });
      io.out(command === 'skip' ? `Skipping ${key}.` : `No longer skipping ${key}.`);
      return 0;
    }
    case 'alias': {
      const from = need(rest[0], 'source project key');
      const to = need(rest[1], 'target project key');
      update(io, (cfg) => {
        cfg.aliases[from] = to;
      });
      io.out(`${from} now counts as ${to}.`);
      return 0;
    }
    case 'assign': {
      const key = sessionKey(rest[0]);
      const project = need(rest[1], 'project key');
      update(io, (cfg) => {
        cfg.assignments[key] = project;
      });
      io.out(`${key} now belongs to ${project}.`);
      return 0;
    }
    case 'sync': {
      const { values } = parseArgs({
        args: rest,
        options: {
          project: { type: 'string' },
          session: { type: 'string' },
          'dry-run': { type: 'boolean' },
          all: { type: 'boolean' },
          auto: { type: 'boolean' },
          'auto-child': { type: 'boolean' },
          hook: { type: 'string' },
          trigger: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
        },
      });
      if (values.auto) {
        // Return at once so closing Claude Code or Antigravity is never delayed; a detached child does the work.
        spawnAutoChild(io);
        if (values.hook === 'antigravity') io.out('{}');
        return 0;
      }
      if (values['auto-child']) {
        await runAutoChild({ ...scanOpts(io), fetchImpl: io.fetchImpl, ...(io.llm !== undefined ? { llm: io.llm } : {}) });
        return 0;
      }
      const chosen = io.llm === undefined ? runLlm(io, values.provider, values.model) : undefined;
      const trigger = triggerOf(io, values.trigger);
      const dryRun = values['dry-run'] === true;
      const plain = !dryRun && !values.project && !values.session;
      if (plain) await offerNewProjects(io);
      const wanted = values.project;
      if (wanted && !values.session && !loadConfig(io.hubDir).tracked.some((k) => projectMatches(wanted, k))) {
        throw new Fail(`"${wanted}" is not tracked, so nothing would be uploaded. Run \`hub track ${wanted}\` first.`);
      }
      // In a terminal, say what is happening: an upload of many sessions can take a while.
      const progress = io.interactive && !dryRun ? io.progress : undefined;
      let shown = false;
      if (io.interactive && !dryRun) io.out(`Syncing ${plural(loadConfig(io.hubDir).tracked.length, 'tracked project')}…`);
      // A real sync shares the auto sync's lock, so the two never summarize the same sessions at once.
      const now = io.now ?? (() => new Date());
      const lockPath = join(io.hubDir, LOCK_FILE);
      const waitMinutes = 15;
      let held: Held | null = null;
      if (!dryRun) {
        mkdirSync(io.hubDir, { recursive: true });
        held = await waitForLock(lockPath, {
          now,
          sleep: io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
          timeoutMs: waitMinutes * 60 * 1000,
          onWait: () => io.out('Another sync is running on this computer. Waiting for it to finish…'),
        });
        if (!held) {
          throw new Fail(
            `A sync is still running on this computer after ${waitMinutes} minutes. Run hub sync again once it finishes; hub auto status shows its last line.`,
          );
        }
      }
      const stopHeartbeat = held ? startLockHeartbeat(held, now) : undefined;
      const stopInterrupt = held && io.onInterrupt ? io.onInterrupt(() => releaseLock(held)) : undefined;
      let report: SyncReport;
      try {
        report = await runSync({
          ...scanOpts(io),
          fetchImpl: io.fetchImpl,
          ...(io.llm !== undefined ? { llm: io.llm } : chosen ?? {}),
          dryRun,
          all: values.all === true,
          project: values.project,
          session: values.session,
          trigger,
          ...(io.cwd ? { cwd: io.cwd } : {}),
          ...(io.runCommand ? { run: io.runCommand } : {}),
          onProgress:
            progress &&
            ((p) => {
              shown = true;
              const part = p.part ? ` (part ${p.part.index}/${p.part.total})` : '';
              progress(`${PROGRESS_STEP[p.step]} ${p.done}/${p.total}  ${shortName(p.project)}${part}`);
            }),
        });
      } finally {
        stopHeartbeat?.();
        if (held) releaseLock(held);
        stopInterrupt?.();
      }
      // An auto sync that found the lock taken left a flag; nobody else is running now, so let a child take it.
      if (held && existsSync(join(io.hubDir, RERUN_FILE))) spawnAutoChild(io);
      if (progress && shown) progress('');
      printReport(io, report, dryRun);
      return report.errors.length > 0 ? 1 : 0;
    }
    case 'forget': {
      const { values, positionals } = parseArgs({ args: rest, options: { session: { type: 'string' } }, allowPositionals: true });
      const r = remote(io);
      const what = values.session ? sessionKey(values.session, true) : need(positionals[0], 'project');
      const answer = (await io.ask(`Delete ${what} from the server? This cannot be undone. Type yes to confirm: `)).trim();
      if (answer !== 'yes') {
        io.err('Not confirmed. Nothing was deleted.');
        return 1;
      }
      if (values.session) {
        const i = what.indexOf(':');
        await deleteRemote(r, { source: what.slice(0, i), id: what.slice(i + 1) });
      } else {
        await deleteRemote(r, { project: what });
      }
      io.out(`Deleted ${what} from the server. Local files are untouched.`);
      return 0;
    }
    case 'status': {
      const status = await getStatus(remote(io));
      io.out(JSON.stringify(status, null, 2));
      const waiting = loadState(io.hubDir).last_waiting;
      if (waiting) io.out(`${plural(waiting.count, 'session')} waiting on this computer${waiting.reason ? `: ${waiting.reason}` : ''}`);
      const pages = status.pages_needed ?? [];
      if (pages.length > 0) io.out(`${plural(pages.length, 'project page')} waiting for an update: ${pages.join(', ')}`);
      const owed = status.summaries_owed ?? 0;
      if (owed > 0) io.out(`${owed} ${owed === 1 ? 'summary' : 'summaries'} owed after re-cleaning`);
      return 0;
    }
    case 'ping': {
      await sendHeartbeat(remote(io));
      io.out('The hub knows this computer is on.');
      if (loadConfig(io.hubDir).auto_update !== false) {
        try {
          const result = await updateAndLog(io);
          if (result.status === 'updated') io.out(`Updated hub to ${result.version}.`);
        } catch (e) {
          // The heartbeat got through, which is what this command answers for; doctor shows the failed update.
          io.err(`Couldn't update hub: ${friendlyMessage(e, io.hubDir)}`);
        }
      }
      return 0;
    }
    case 'update':
      return updateCase(io, rest[0]);
    case 'resummarize': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { all: { type: 'boolean' }, 'model-not': { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } },
        allowPositionals: true,
      });
      const chosen = io.llm === undefined ? runLlm(io, values.provider, values.model) : undefined;
      const report = await runResummarize({
        hubDir: io.hubDir,
        home: io.home,
        project: positionals[0],
        all: values.all === true,
        modelNot: values['model-not'],
        fetchImpl: io.fetchImpl,
        ...(io.llm !== undefined ? { llm: io.llm } : chosen ?? {}),
      });
      io.out(`Rewrote ${report.rewritten.length} ${report.rewritten.length === 1 ? 'summary' : 'summaries'}.`);
      if (report.waiting.count > 0) io.out(`${plural(report.waiting.count, 'session')} waiting${report.waiting.reason ? `: ${report.waiting.reason}` : ''}`);
      if (report.pages.updated.length > 0) io.out(`Rebuilt ${plural(report.pages.updated.length, 'project page')}.`);
      if (report.pages.left.length > 0) io.out(`${plural(report.pages.left.length, 'page')} left for the next run`);
      return 0;
    }
    case 'summaries': {
      const [what, value] = rest;
      const current = loadConfig(io.hubDir).summaries ?? {};
      if (what === undefined) {
        io.out(`provider: ${current.provider ?? 'claude-code'}`);
        io.out(`model: ${current.model ?? DEFAULT_SUMMARY_MODEL}`);
        io.out(`effort: ${current.effort ?? DEFAULT_SUMMARY_EFFORT}`);
        io.out(`antigravity model: ${antigravityModelOf({ summaries: current })}`);
        return 0;
      }
      if (what === 'antigravity-model') {
        const model = need(value, 'Antigravity model name');
        update(io, (cfg) => {
          cfg.summaries = { ...cfg.summaries, antigravity_model: model };
        });
        io.out(`Antigravity summaries on this computer now use ${model}.`);
        return 0;
      }
      if (what === 'provider') {
        const provider = need(value, 'provider') as SummaryProvider;
        if (!PROVIDERS.includes(provider)) throw new Fail(`Provider must be one of: ${PROVIDERS.join(', ')}.`);
        update(io, (cfg) => {
          cfg.summaries = { ...cfg.summaries, provider };
        });
        io.out(`Summaries on this computer now use provider ${provider}.`);
        return 0;
      }
      if (what === 'model') {
        const model = need(value, 'model id');
        update(io, (cfg) => {
          cfg.summaries = { ...cfg.summaries, model };
        });
        io.out(`Summaries on this computer now use ${model}.`);
        return 0;
      }
      if (what === 'effort') {
        const level = need(value, 'effort level') as Effort;
        if (!EFFORTS.includes(level)) throw new Fail(`Effort must be one of: ${EFFORTS.join(', ')}.`);
        update(io, (cfg) => {
          cfg.summaries = { ...cfg.summaries, effort: level };
        });
        io.out(`Summaries on this computer now use effort ${level}.`);
        return 0;
      }
      throw new Fail(USAGE);
    }
    case 'connect': {
      const { code } = await requestConnectCode(remote(io));
      io.out(`Sign-in code: ${code}`);
      io.out("Valid for 10 minutes, for one use. Enter it on the hub's sign-in page when claude.ai asks you to sign in.");
      return 0;
    }
    case 'login': {
      const { values } = parseArgs({ args: rest, options: { url: { type: 'string' }, name: { type: 'string' } } });
      const saved = loadConfig(io.hubDir).server_url;
      const trim = (u: string): string => u.trim().replace(/\/+$/, '');
      const url = trim(values.url || saved || (await io.ask('Hub address (https://...): ')));
      if (!/^https?:\/\//i.test(url)) throw new Fail('The hub address must start with http:// or https://');
      if (saved && trim(saved) !== url) {
        const answer = (await io.ask(`This computer is connected to ${saved}. Replace it with ${url}? (y/N) `)).trim().toLowerCase();
        if (answer !== 'y') {
          io.err('Not replaced. Nothing was changed.');
          return 1;
        }
      }
      const host = (io.hostname ?? hostname)();
      const name = values.name ?? ((await io.ask(`Name for this computer [${host}]: `)).trim() || host);
      const code = (await io.ask('Code from the dashboard (Computers > Add a computer): ')).trim();
      if (code === '') throw new Fail('No code entered. Nothing saved.');
      const { label } = await connectWithCode(io, url, code, name);
      io.out(`Connected as "${label}". Next: hub projects, then hub track <project> and hub sync.`);
      return 0;
    }
    case 'install-commands': {
      const { values } = parseArgs({ args: rest, options: { dir: { type: 'string' }, 'antigravity-dir': { type: 'string' } } });
      const dir = values.dir ?? join(io.home, '.claude', 'commands');
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(SLASH_COMMANDS)) writeFileSync(join(dir, name), text);
      io.out(`Installed ${Object.keys(SLASH_COMMANDS).length} slash commands in ${dir}.`);
      const agyDir = values['antigravity-dir'] ?? (!values.dir && antigravityInstalled(io) ? join(io.home, '.gemini', 'config', 'skills') : null);
      if (agyDir) {
        for (const [name, text] of Object.entries(ANTIGRAVITY_SKILLS)) {
          const skillDir = join(agyDir, name);
          mkdirSync(skillDir, { recursive: true });
          writeFileSync(join(skillDir, 'SKILL.md'), text);
        }
        io.out(`Installed ${Object.keys(ANTIGRAVITY_SKILLS).length} Antigravity skills in ${agyDir}.`);
      }
      return 0;
    }
    case '--version':
      io.out(HUB_VERSION);
      return 0;
    case 'setup':
      return setupCase(io, rest, () => dispatch(['sync'], io));
    case 'doctor':
      return doctorCase(io);
    case 'auto':
      return autoCase(io, rest[0]);
    case 'personal':
      await personal(io, rest);
      return 0;
    case 'docs':
      return docsCase(io, rest);
    case 'import':
      return importCase(io, rest);
    default:
      throw new Fail(USAGE);
  }
}

const DAY_MS = 86_400_000;
const QUIET_DAYS = 3;

function ago(iso: string, now: number): string {
  const min = Math.round((now - Date.parse(iso)) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/**
 * `hub doctor`: one line per piece of the setup, with the fix for anything wrong. Exit 1 only for
 * problems that stop uploads; warnings ("!") and skipped checks ("–") do not fail it.
 */
async function doctorCase(io: Io): Promise<number> {
  const rows: [Mark, string, string][] = [];
  const add = (mark: Mark, label: string, text: string): void => {
    rows.push([mark, label, text]);
  };
  const now = Date.now();
  const cfg = loadConfig(io.hubDir);
  const token = loadToken(io.hubDir);

  add('✓', 'hub command', `${HUB_VERSION}, ${bundleOf(io)}`);
  const lastUpdate = lastLogLine(updateLog(io));
  if (cfg.auto_update === false) add('–', 'Updates', 'automatic updates off. Update with: hub update');
  else if (updateFailed(io)) add('!', 'Updates', `the last one failed: ${lastUpdate}. Try: hub update`);
  else if (!heartbeatScheduled(scheduleEnv(io))) add('–', 'Updates', 'not automatic without the hourly heartbeat. Turn on with: hub auto on');
  else add('✓', 'Updates', lastUpdate ? `automatic, last: ${lastUpdate}` : 'automatic');
  let hubWritesSummaries = false;

  // Uploading: where to, and whether the hub accepts this computer.
  if (!cfg.server_url) {
    add('✗', 'Hub address', 'not set. Run: hub login');
  } else {
    const url = cfg.server_url.replace(/\/+$/, '');
    add('✓', 'Hub address', url);
    if (!token) {
      add('✗', 'Connection', 'no upload token saved. Run: hub login');
    } else {
      try {
        const s = await getStatus({ url: cfg.server_url, token, fetchImpl: io.fetchImpl });
        hubWritesSummaries = s.server_summaries === true;
        add('✓', 'Connection', `hub reachable, token accepted (${s.projects ?? '?'} projects, ${s.sessions ?? '?'} sessions)`);
      } catch (e) {
        const refused = /answered 40[13]/.test((e as Error).message);
        add('✗', 'Connection', refused ? "the hub refused this computer's token. Run: hub login" : `could not reach ${url}. Check the address and your network.`);
      }
    }
  }

  // What gets uploaded, and when it last was.
  const fresh = newProjects(listProjects(scanOpts(io)), cfg);
  if (cfg.tracked.length === 0) add('!', 'Tracked projects', 'none yet. Run: hub sync');
  else add('✓', 'Tracked projects', String(cfg.tracked.length));
  if (fresh.length > 0) {
    const names = fresh.slice(0, 5).map((r) => shortName(r.key)).join(', ');
    add('!', 'New projects', `${fresh.length} not decided (${names}${fresh.length > 5 ? ', …' : ''}). Run: hub sync`);
  }
  if (cfg.tracked.length > 0) {
    const last = Object.values(loadState(io.hubDir).files)
      .map((f) => f.synced_at)
      .filter((t): t is string => typeof t === 'string')
      .sort()
      .at(-1);
    if (!last) add('!', 'Last sync', 'never from this computer. Run: hub sync');
    else if (now - Date.parse(last) > QUIET_DAYS * DAY_MS) add('!', 'Last sync', `${ago(last, now)}. Run: hub sync`);
    else add('✓', 'Last sync', ago(last, now));
  }

  // Automatic sync is optional, so "off" is not a problem.
  const logPath = join(io.hubDir, 'auto.log');
  const auto = autoStatus(join(io.home, '.claude', 'settings.json'), logPath);
  const agyHooksPath = join(io.home, '.gemini', 'config', 'hooks.json');
  const hasAgy = antigravityInstalled(io);
  const agyAuto = hasAgy || existsSync(agyHooksPath) ? antigravityAutoStatus(agyHooksPath, logPath) : { on: false, lastLine: auto.lastLine };
  const autoOnAny = auto.on || agyAuto.on;
  const lastAutoLine = auto.lastLine ?? agyAuto.lastLine;
  if (!autoOnAny) add('–', 'Automatic sync', 'off (optional). Turn on with: hub auto on');
  else if (lastAutoLine && / error /.test(lastAutoLine)) add('!', 'Automatic sync', `on, but the last run failed: ${lastAutoLine}`);
  else {
    const which = hasAgy ? ` (${[auto.on && 'Claude Code', agyAuto.on && 'Antigravity'].filter(Boolean).join(', ')})` : '';
    add('✓', 'Automatic sync', lastAutoLine ? `on${which}, last run: ${lastAutoLine}` : `on${which}, no run yet`);
  }

  // The slash commands and Antigravity skills, compared with the copies this hub command carries.
  const dir = join(io.home, '.claude', 'commands');
  const names = Object.keys(SLASH_COMMANDS);
  const stale = names.filter((n) => !existsSync(join(dir, n)) || readFileSync(join(dir, n), 'utf8') !== SLASH_COMMANDS[n]);
  if (stale.length === 0) add('✓', 'Slash commands', `${names.length} installed, up to date`);
  else add('!', 'Slash commands', `${stale.length} missing or out of date. Run: hub install-commands`);

  if (hasAgy) {
    const skillsDir = join(io.home, '.gemini', 'config', 'skills');
    const skillNames = Object.keys(ANTIGRAVITY_SKILLS);
    const staleSkills = skillNames.filter(
      (n) => !existsSync(join(skillsDir, n, 'SKILL.md')) || readFileSync(join(skillsDir, n, 'SKILL.md'), 'utf8') !== ANTIGRAVITY_SKILLS[n],
    );
    if (staleSkills.length === 0) add('✓', 'Antigravity skills', `${skillNames.length} installed, up to date`);
    else add('!', 'Antigravity skills', `${staleSkills.length} missing or out of date. Run: hub install-commands`);
  }

  // Reading: whether Claude Code and Antigravity on this computer can reach the hub.
  const runClaude = io.runClaude ?? runClaudeCommand;
  const claude = runClaude(['mcp', 'list']);
  const hubLines = claude.output.split(/\r?\n/).filter((l) => /context-hub/i.test(l));
  if (!claude.found) add('–', 'Claude Code', 'not installed here, skipped');
  else if (hubLines.some((l) => /✓|✔|connected/i.test(l) && !/failed|✗|needs/i.test(l))) add('✓', 'Claude Code', 'context-hub connected');
  else if (hubLines.length > 0) add('!', 'Claude Code', `context-hub listed but not connected: ${hubLines[0]!.trim()}`);
  else add('!', 'Claude Code', 'no context-hub connection. Add the connector to this Claude account (docs/using.md: "Read from the hub in the Claude apps").');

  const [agyMcpMark, agyMcpText] = antigravityMcpRow(io, cfg);
  add(agyMcpMark, 'Antigravity', agyMcpText);

  // Summaries: written here by Claude Code, on its sign-in.
  const [summariesMark, summariesText] = summariesRow(io, cfg, hubWritesSummaries);
  add(summariesMark, 'Summaries', summariesText);
  const waiting = loadState(io.hubDir).last_waiting;
  if (waiting) add('!', 'Waiting summaries', `${plural(waiting.count, 'session')}${waiting.reason ? `: ${waiting.reason}` : ''}`);

  const width = Math.max(...rows.map(([, label]) => label.length)) + 2;
  for (const [mark, label, text] of rows) io.out(marked(io, mark, `${label.padEnd(width)}${text}`));
  const fails = rows.filter(([m]) => m === '✗').length;
  const warns = rows.filter(([m]) => m === '!').length;
  io.out('');
  const counts = [fails > 0 && `${plural(fails, 'problem')} to fix`, warns > 0 && `${plural(warns, 'thing')} to look at`].filter(Boolean);
  io.out(paint(io, 'bold', counts.length > 0 ? `${counts.join(', ')}.` : 'All good.'));
  return fails > 0 ? 1 : 0;
}

export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (e) {
    io.err(friendlyMessage(e, io.hubDir));
    return 1;
  }
}
