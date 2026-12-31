import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Fail } from './errors.js';
import { canonicalKey, type Effort, type Level, type PersonalEntry } from '@context-hub/core';

export interface DocFolder {
  /** The project key the documents belong to. */
  project: string;
  /** Absolute path of the folder. */
  path: string;
  /** Names the folder in document ids, so the same notes get the same id on every computer. */
  label: string;
  /** File and folder names to leave out, at any depth. A `*` stands for any run of characters. */
  exclude: string[];
}

/** claude-code (default): only Claude Code. antigravity: only `agy`. auto: Claude Code, then `agy` on sign-out or usage limit. */
export type SummaryProvider = 'auto' | 'claude-code' | 'antigravity';

export interface Config {
  server_url: string;
  /** Project keys that `hub sync` uploads. Empty by default. */
  tracked: string[];
  /** Session keys ("<source>:<id>") excluded from tracked projects. */
  skipped: string[];
  /** Project keys the user said no to; `hub sync` does not ask about them again. */
  declined: string[];
  /** Project key -> project key. */
  aliases: Record<string, string>;
  /** Session key -> project key. */
  assignments: Record<string, string>;
  personal: { card: Level; list: Level };
  /** Folders of Markdown notes uploaded with their project. */
  docs: DocFolder[];
  /** How this computer writes summaries. Not part of the settings fingerprint: changing it re-uploads nothing. */
  summaries?: {
    provider?: SummaryProvider;
    model?: string;
    effort?: Effort;
    /** The model Antigravity uses, kept apart from `model` so `auto` can fall back to it without handing Claude a Gemini name. */
    antigravity_model?: string;
  };
  /** The hub's name for this computer, from the token it issued. */
  label?: string;
  /** The version of hub that last ran `hub setup`, so the next run can say "updated from X". */
  setup_version?: string;
  /** False turns off the hourly update of the hub command. Left out means on. */
  auto_update?: boolean;
}

export const DEFAULT_SUMMARY_MODEL = 'claude-haiku-5-5';
export const DEFAULT_ANTIGRAVITY_SUMMARY_MODEL = 'gemini-3.8-flash-low';
export const DEFAULT_SUMMARY_EFFORT: Effort = 'low';

const ANTIGRAVITY_MODEL = /^(?:gemini-|gpt-)/i;

/** True for a `model` setting that only Antigravity can run (an older way to choose its model). */
export function isAntigravityModel(model: string | undefined): boolean {
  return model !== undefined && ANTIGRAVITY_MODEL.test(model);
}

/** The model Antigravity runs with on this computer: its own setting, else an Antigravity-only `model`, else the default. */
export function antigravityModelOf(cfg: Pick<Config, 'summaries'>): string {
  const s = cfg.summaries;
  if (s?.antigravity_model) return s.antigravity_model;
  if (s?.model && (s.provider === 'antigravity' || isAntigravityModel(s.model))) return s.model;
  return DEFAULT_ANTIGRAVITY_SUMMARY_MODEL;
}

/** The model Claude Code runs with: `model`, unless it names an Antigravity-only model. */
export function claudeModelOf(cfg: Pick<Config, 'summaries'>): string {
  const model = cfg.summaries?.model;
  return model && !isAntigravityModel(model) ? model : DEFAULT_SUMMARY_MODEL;
}
/** The most summaries one sync writes, unless it is run with --all. */
export const SUMMARY_CAP = 20;

export interface StateEntry {
  size: number;
  mtimeMs: number;
  project_key: string;
  /** Content hash last confirmed by the server, or null if never uploaded. */
  hash: string | null;
  synced_at: string | null;
  /** How many syncs in a row failed to write a summary for this content. At 3 the session is uploaded as failed. */
  digest_failures?: { hash: string; count: number };
}

export interface State {
  /** Fingerprint of the settings in force at the last complete sync. */
  fingerprint: string;
  /** Keyed by source file path. */
  files: Record<string, StateEntry>;
  /** What the last sync left waiting, for `hub status`. */
  last_waiting?: { count: number; reason: string | null; at: string };
  /** The main checkout of each project on this computer, by project key. */
  repos?: Record<string, string>;
  /** The hash of the git facts each project's page was last checked against, by project key. */
  git_checked?: Record<string, string>;
}

export function hubDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CONTEXT_HUB_HOME || join(homedir(), '.context-hub');
}

const defaultConfig = (): Config => ({
  server_url: '',
  tracked: [],
  skipped: [],
  declined: [],
  aliases: {},
  assignments: {},
  personal: { card: 'partial', list: 'warn' },
  docs: [],
});

function readJson<T>(dir: string, name: string, fallback: T): T {
  const path = join(dir, name);
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    throw new Fail(`${path}: ${name} is not valid JSON. Fix or delete the file.`);
  }
}

function writePrivate(dir: string, name: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  try {
    chmodSync(path, 0o600); // no effect on Windows, where the user profile ACL applies
  } catch {
    // best effort
  }
}

export function loadConfig(dir: string): Config {
  const saved = readJson<Partial<Config>>(dir, 'config.json', {});
  const d = defaultConfig();
  const cfg = { ...d, ...saved, personal: { ...d.personal, ...(saved.personal ?? {}) } };
  // Keys saved before SSH host aliases were folded still name the same projects.
  const keys = (list: string[]) => [...new Set(list.map(canonicalKey))];
  return {
    ...cfg,
    tracked: keys(cfg.tracked),
    declined: keys(cfg.declined),
    docs: cfg.docs.map((f) => ({ ...f, project: canonicalKey(f.project) })),
  };
}

export function saveConfig(dir: string, cfg: Config): void {
  writePrivate(dir, 'config.json', JSON.stringify(cfg, null, 2) + '\n');
}

export function loadState(dir: string): State {
  const saved = readJson<Partial<State>>(dir, 'state.json', {});
  return {
    fingerprint: saved.fingerprint ?? '',
    files: saved.files ?? {},
    ...(saved.last_waiting ? { last_waiting: saved.last_waiting } : {}),
    ...(saved.repos ? { repos: saved.repos } : {}),
    ...(saved.git_checked ? { git_checked: saved.git_checked } : {}),
  };
}

export function saveState(dir: string, state: State): void {
  writePrivate(dir, 'state.json', JSON.stringify(state, null, 2) + '\n');
}

export function loadPersonal(dir: string): PersonalEntry[] {
  return readJson<{ entries?: PersonalEntry[] }>(dir, 'personal.json', {}).entries ?? [];
}

export function savePersonal(dir: string, entries: PersonalEntry[]): void {
  writePrivate(dir, 'personal.json', JSON.stringify({ entries }, null, 2) + '\n');
}

export function loadToken(dir: string): string | null {
  const path = join(dir, 'credentials');
  if (!existsSync(path)) return null;
  const token = readFileSync(path, 'utf8').trim();
  return token === '' ? null : token;
}

export function saveToken(dir: string, token: string): void {
  writePrivate(dir, 'credentials', token.trim() + '\n');
}

/**
 * Bump this whenever a change alters what an unchanged session file turns into:
 * an adapter reads something new, a secret or personal-data rule is added, a cap
 * changes. The next sync then re-reads every tracked session once and uploads
 * those whose output differs. Without a bump, files that did not change on disk
 * are skipped and never get the improvement.
 *
 * 1: first release
 * 2: account id read from bridge-session records; hub tokens stripped
 * 3: project decided by vote over every folder a session ran in, not the first
 * 4: SSH host aliases folded into their host; a deleted Claude Code worktree filed under its repo
 * 5: antigravity-cli root, title from annotations, running tool alignment, file path hints resolved via parent dir
 */
export const COLLECTOR_REVISION = 5;

/** Covers everything that changes what a session looks like when uploaded. */
export function settingsFingerprint(cfg: Config, entries: PersonalEntry[], revision: number = COLLECTOR_REVISION): string {
  const sorted = (o: Record<string, string>) => Object.entries(o).sort(([a], [b]) => a.localeCompare(b));
  const material = JSON.stringify({
    revision,
    aliases: sorted(cfg.aliases),
    assignments: sorted(cfg.assignments),
    personal: [cfg.personal.card, cfg.personal.list],
    entries: entries.map((e) => [e.label, e.value, e.level ?? null]),
  });
  return createHash('sha256').update(material).digest('hex');
}
