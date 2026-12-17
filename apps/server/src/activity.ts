import type { Trigger } from '@context-hub/core';
import type { Db } from './db.js';
import { logger } from './logger.js';

export type Direction = 'in' | 'out';
export type Action = 'upload' | 'delete' | 'note' | 'sync' | 'list_projects' | 'get_project' | 'search' | 'get_session';

export interface ActivityEntry {
  direction: Direction;
  action: Action;
  projectKey: string | null;
  sessionRef: string | null;
  actor: string;
  detail: string | null;
  /** What started the computer's run, when it said. */
  trigger?: Trigger | null;
}

export interface ActivityRow extends ActivityEntry {
  id: number;
  at: string;
}

export interface SyncRun {
  id: number;
  tokenId: number;
  finishedAt: string;
  uploaded: number;
  unchanged: number;
  errors: number;
  receivedAt: string;
}

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** Record one event and drop anything older than 30 days. */
export function logActivity(db: Db, e: ActivityEntry, now: string): void {
  const cutoff = new Date(Date.parse(now) - KEEP_MS).toISOString();
  db.transaction(() => {
    db.prepare('DELETE FROM activity WHERE at < ?').run(cutoff);
    db.prepare(
      'INSERT INTO activity(at, direction, action, project_key, session_ref, actor, detail, trigger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(now, e.direction, e.action, e.projectKey, e.sessionRef, e.actor, e.detail, e.trigger ?? null);
  })();
}

/** Like logActivity, but a failure is written to the server log and swallowed: logging must never fail a request. */
export function logActivitySafe(db: Db, e: ActivityEntry, now: string, log: (line: string) => void = (line) => logger.error(line)): void {
  try {
    logActivity(db, e, now);
  } catch (err) {
    log(`activity log failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Which rows a listing covers: a direction, a project key, both or neither. */
export interface ActivityFilter {
  direction?: Direction;
  projectKey?: string;
}

function activityWhere(opts: ActivityFilter): { where: string; args: string[] } {
  const parts: string[] = [];
  const args: string[] = [];
  if (opts.direction) {
    parts.push('direction = ?');
    args.push(opts.direction);
  }
  if (opts.projectKey !== undefined) {
    parts.push('project_key = ?');
    args.push(opts.projectKey);
  }
  return { where: parts.length === 0 ? '' : `WHERE ${parts.join(' AND ')}`, args };
}

/** Newest first. */
export function listActivity(db: Db, opts: ActivityFilter & { limit: number; offset: number }): ActivityRow[] {
  const { where, args } = activityWhere(opts);
  return db
    .prepare(
      `SELECT id, at, direction, action, project_key AS projectKey, session_ref AS sessionRef, actor, detail, trigger
       FROM activity ${where} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, opts.limit, opts.offset) as ActivityRow[];
}

/** How many rows a listing would have, so the Activity page knows its last page. */
export function countActivity(db: Db, opts: ActivityFilter = {}): number {
  const { where, args } = activityWhere(opts);
  return (db.prepare(`SELECT COUNT(*) AS n FROM activity ${where}`).get(...args) as { n: number }).n;
}

/** The project keys that have activity in the log, for the project filter, by most recent first. */
export function activityProjects(db: Db): string[] {
  return (
    db
      .prepare('SELECT project_key AS k FROM activity WHERE project_key IS NOT NULL GROUP BY project_key ORDER BY MAX(at) DESC')
      .all() as { k: string }[]
  ).map((r) => r.k);
}

/** One UTC day of the log: what was saved into the hub and what was read out of it. */
export interface ActivityDay {
  day: string;
  saved: number;
  read: number;
}

/**
 * Saved and read events per UTC day for the last `days` days, oldest first, with 0 for quiet days. Sync runs
 * are left out: a computer reports one whether or not it saved anything.
 */
export function dailyActivity(db: Db, now: string, days: number, projectKey?: string): ActivityDay[] {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const from = new Date(today - (days - 1) * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT substr(at, 1, 10) AS day, SUM(direction = 'in') AS saved, SUM(direction = 'out') AS read
       FROM activity WHERE action <> 'sync' AND at >= ? AND (? IS NULL OR project_key = ?) GROUP BY day`,
    )
    .all(from, projectKey ?? null, projectKey ?? null) as ActivityDay[];
  const byDay = new Map(rows.map((r) => [r.day, r]));
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10);
    const r = byDay.get(day);
    return { day, saved: r?.saved ?? 0, read: r?.read ?? 0 };
  });
}

export function forgetActivityForSession(db: Db, sessionRef: string): void {
  db.prepare('DELETE FROM activity WHERE session_ref = ?').run(sessionRef);
}

export function forgetActivityForProject(db: Db, projectKey: string): void {
  db.prepare('DELETE FROM activity WHERE project_key = ?').run(projectKey);
}

export interface PageLeft {
  project: string;
  reason: string;
}

/**
 * Store a run the collector reported, and show it in the activity log. `pagesLeft`, when the run
 * sent it, replaces the pages this computer last said it left.
 */
export function recordSyncRun(
  db: Db,
  r: {
    tokenId: number;
    finishedAt: string;
    uploaded: number;
    unchanged: number;
    errors: number;
    pagesLeft?: PageLeft[];
    trigger?: Trigger | null;
  },
  now: string,
): void {
  db.transaction(() => {
    db.prepare(
      'INSERT INTO sync_runs(token_id, finished_at, uploaded, unchanged, errors, received_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(r.tokenId, r.finishedAt, r.uploaded, r.unchanged, r.errors, now);
    // A computer marked away or retired that syncs is back.
    db.prepare('UPDATE tokens SET mark = NULL, marked_at = NULL WHERE id = ?').run(r.tokenId);
    if (r.pagesLeft !== undefined) {
      db.prepare('DELETE FROM page_skips WHERE token_id = ?').run(r.tokenId);
      const insert = db.prepare(
        'INSERT INTO page_skips(token_id, project_key, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET reason = excluded.reason',
      );
      for (const p of r.pagesLeft) insert.run(r.tokenId, p.project, p.reason, r.finishedAt);
    }
    const token = db.prepare('SELECT label FROM tokens WHERE id = ?').get(r.tokenId) as { label: string } | undefined;
    const actor = token ? token.label : 'a computer';
    const detail = `${r.uploaded} uploaded, ${r.unchanged} unchanged${r.errors > 0 ? `, ${r.errors} errors` : ''}`;
    logActivity(
      db,
      { direction: 'in', action: 'sync', projectKey: null, sessionRef: null, actor, detail, trigger: r.trigger ?? null },
      now,
    );
  })();
}

/** Remember that this computer uploads sessions for the project. */
export function recordUploader(db: Db, projectKey: string, tokenId: number, now: string): void {
  db.prepare(
    `INSERT INTO project_uploaders(project_key, token_id, last_upload_at) VALUES (?, ?, ?)
     ON CONFLICT DO UPDATE SET last_upload_at = excluded.last_upload_at`,
  ).run(projectKey, tokenId, now);
}

/** The computers, not revoked, that upload this project's sessions, each with its last reported sync. Latest sync first. */
export function projectUploaders(db: Db, projectKey: string): { id: number; label: string; lastSync: string | null }[] {
  return db
    .prepare(
      `SELECT t.id, t.label, (SELECT MAX(r.finished_at) FROM sync_runs r WHERE r.token_id = t.id) AS lastSync
       FROM project_uploaders u JOIN tokens t ON t.id = u.token_id
       WHERE u.project_key = ? AND t.revoked_at IS NULL
       ORDER BY lastSync IS NULL, lastSync DESC, t.label`,
    )
    .all(projectKey) as { id: number; label: string; lastSync: string | null }[];
}

/** The most recent run across all tokens. */
export function latestSyncRun(db: Db): SyncRun | null {
  const row = db
    .prepare(
      `SELECT id, token_id AS tokenId, finished_at AS finishedAt, uploaded, unchanged, errors, received_at AS receivedAt
       FROM sync_runs ORDER BY finished_at DESC, id DESC LIMIT 1`,
    )
    .get() as SyncRun | undefined;
  return row ?? null;
}
