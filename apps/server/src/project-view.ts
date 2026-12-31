import type { Db } from './db.js';
import { getDigest, getProjectState } from './digest-store.js';
import { mergedInto, type ProjectMember } from './project-merges.js';
import { documentPath, isScratch, projectName, publicId, type DocumentSummary, type ProjectStateView } from './store.js';

/** A line of a session's digest, with the session and the message it came from. */
export interface LoggedItem {
  session_id: string;
  title: string;
  goal: string;
  at: string | null;
  seq: number | null;
  text: string;
  /** Why it was decided. Null for an open item. */
  why: string | null;
}

export interface ProjectSession {
  session_id: string;
  source: string;
  title: string;
  goal: string | null;
  last_activity_at: string | null;
  /** True while its summary is still to be written. */
  pending: boolean;
}

const marks = (members: ProjectMember[]): string => members.map(() => '?').join(', ');
const ids = (members: ProjectMember[]): number[] => members.map((m) => m.id);

/** The briefing of the first of these that has one: the project's own, else an older name's. */
export function familyState(db: Db, members: ProjectMember[]): ProjectStateView | null {
  for (const m of members) {
    const page = getProjectState(db, m.id);
    if (page !== null) return { summary: page.summary, body: page.body, updated_at: page.updated_at, stale: page.dirty };
  }
  return null;
}

export function familySessions(db: Db, members: ProjectMember[], limit: number): ProjectSession[] {
  const rows = db
    .prepare(
      `SELECT id, source, source_session_id, title, last_activity_at FROM sessions
       WHERE project_id IN (${marks(members)}) AND parent IS NULL AND source <> 'doc'
       ORDER BY last_activity_at DESC, id DESC LIMIT ?`,
    )
    .all(...ids(members), limit) as { id: number; source: string; source_session_id: string; title: string; last_activity_at: string | null }[];
  return rows.map((r) => {
    const digest = getDigest(db, r.id);
    return {
      session_id: publicId(r.source, r.source_session_id),
      source: r.source,
      title: r.title,
      goal: digest?.body?.goal ?? null,
      last_activity_at: r.last_activity_at,
      pending: digest?.status === 'pending',
    };
  });
}

export function familyDocuments(db: Db, members: ProjectMember[], limit: number): { documents: DocumentSummary[]; count: number } {
  const from = `FROM sessions WHERE project_id IN (${marks(members)}) AND source = 'doc'`;
  const rows = db
    .prepare(`SELECT source_session_id AS id, title, last_activity_at ${from} ORDER BY last_activity_at DESC, source_session_id LIMIT ?`)
    .all(...ids(members), limit) as { id: string; title: string; last_activity_at: string | null }[];
  return {
    documents: rows.map((d) => ({ session_id: publicId('doc', d.id), path: documentPath(d.id), title: d.title, updated_at: d.last_activity_at })),
    count: (db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...ids(members)) as { n: number }).n,
  };
}

export const lastSynced = (db: Db, members: ProjectMember[]): string =>
  (db.prepare(`SELECT MAX(synced_at) AS t FROM sessions WHERE project_id IN (${marks(members)})`).get(...ids(members)) as { t: string }).t;

/** Uploads this close together are taken as one sync, which sends its projects in no useful order. */
const ONE_SYNC_MS = 10 * 60_000;

export interface SyncedProject {
  key: string;
  name: string;
  synced_at: string;
}

/**
 * The project the last sync was about: of those it brought sessions or notes for, the one last
 * worked on. Documents don't count, since a timer uploads them. Scratch folders don't either.
 */
export function lastSyncedProject(db: Db): SyncedProject | null {
  const merged = mergedInto(db);
  const rows = (
    db
      .prepare(
        `SELECT p.key, MAX(s.synced_at) AS synced_at, COALESCE(MAX(s.last_activity_at), '') AS active
         FROM sessions s JOIN projects p ON p.id = s.project_id
         WHERE s.parent IS NULL AND s.source <> 'doc' GROUP BY p.id`,
      )
      .all() as { key: string; synced_at: string; active: string }[]
  )
    .map((r) => ({ ...r, key: merged.get(r.key) ?? r.key }))
    .filter((r) => !isScratch(r.key));
  const newest = Math.max(...rows.map((r) => Date.parse(r.synced_at)));
  const last = rows
    .filter((r) => newest - Date.parse(r.synced_at) <= ONE_SYNC_MS)
    .sort((a, b) => b.active.localeCompare(a.active) || b.synced_at.localeCompare(a.synced_at) || a.key.localeCompare(b.key))[0];
  return last === undefined ? null : { key: last.key, name: projectName(last.key), synced_at: last.synced_at };
}

/** Every decision or open item the sessions' digests hold, newest session first. */
export function familyLog(
  db: Db,
  members: ProjectMember[],
  kind: 'decisions' | 'open_items',
  limit: number,
  offset = 0,
): { items: LoggedItem[]; total: number } {
  const from =
    `FROM sessions s JOIN digests d ON d.session_id = s.id, json_each(d.body, '$.${kind}') j ` +
    `WHERE s.project_id IN (${marks(members)}) AND s.parent IS NULL AND d.body IS NOT NULL`;
  const rows = db
    .prepare(
      `SELECT s.source, s.source_session_id, s.title, s.last_activity_at, json_extract(d.body, '$.goal') AS goal, j.value AS item ${from}
       ORDER BY s.last_activity_at DESC, s.id DESC, j.key LIMIT ? OFFSET ?`,
    )
    .all(...ids(members), limit, offset) as {
    source: string;
    source_session_id: string;
    title: string;
    last_activity_at: string | null;
    goal: string;
    item: string;
  }[];
  return {
    items: rows.map((r) => {
      const item = JSON.parse(r.item) as { what?: string; why?: string; text?: string; seq: number | null };
      return {
        session_id: publicId(r.source, r.source_session_id),
        title: r.title,
        goal: r.goal,
        at: r.last_activity_at,
        seq: item.seq,
        text: item.what ?? item.text ?? '',
        why: item.why ?? null,
      };
    }),
    total: (db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...ids(members)) as { n: number }).n,
  };
}
