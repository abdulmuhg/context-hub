import type { HashedSession, Message, UploadDigest } from '@context-hub/core';
import type { Db } from './db.js';
import { digestCounts, getDigest, getProjectState, markDigestPending, markStateDirty, saveComputerOutcome, type DigestRow, type DigestStatus } from './digest-store.js';
import { deleteSearchRows, searchRowWriter } from './search-rows.js';
import { forgetTags } from './tags.js';

export function publicId(source: string, id: string): string {
  return `${source}:${id}`;
}

export function splitPublicId(value: string): { source: string; id: string } | null {
  const i = value.indexOf(':');
  if (i <= 0 || i === value.length - 1) return null;
  return { source: value.slice(0, i), id: value.slice(i + 1) };
}

export function projectName(key: string): string {
  const named = /^(?:local|notes):(.+)$/s.exec(key);
  if (named) return named[1]!;
  return key.split('/').pop() || key;
}

/** Folders a tool made for a one-off chat, not a project anyone named. */
export const isScratch = (key: string): boolean => projectName(key).startsWith('scratch-');

function removeContent(db: Db, sessionRowId: number): void {
  db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionRowId);
  deleteSearchRows(db, sessionRowId);
}

function pruneEmptyProjects(db: Db): void {
  db.prepare('DELETE FROM projects WHERE id NOT IN (SELECT DISTINCT project_id FROM sessions)').run();
}

export function upsertSession(db: Db, s: HashedSession, now: string): { changed: boolean } {
  return db.transaction((): { changed: boolean } => {
    const existing = db
      .prepare('SELECT id, content_hash, project_id FROM sessions WHERE source = ? AND source_session_id = ?')
      .get(s.source, s.source_session_id) as { id: number; content_hash: string; project_id: number } | undefined;
    if (existing && existing.content_hash === s.content_hash) return { changed: false };

    db.prepare('INSERT INTO projects(key, name, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').run(
      s.project_key,
      projectName(s.project_key),
      now,
    );
    const projectId = (db.prepare('SELECT id FROM projects WHERE key = ?').get(s.project_key) as { id: number }).id;
    // The old project's state page describes work that is leaving it. A document never fed it.
    if (existing && existing.project_id !== projectId && s.source !== 'doc') markStateDirty(db, existing.project_id);

    let rowId: number;
    if (existing) {
      rowId = existing.id;
      removeContent(db, rowId);
      db.prepare(
        `UPDATE sessions SET project_id = ?, account_id = ?, parent = ?, title = ?, cwd = ?, git_branch = ?,
                             started_at = ?, last_activity_at = ?, content_hash = ?, synced_at = ?
         WHERE id = ?`,
      ).run(projectId, s.account_id, s.parent, s.title, s.cwd, s.git_branch, s.started_at, s.last_activity_at, s.content_hash, now, rowId);
    } else {
      const info = db
        .prepare(
          `INSERT INTO sessions(source, source_session_id, project_id, account_id, parent, title, cwd, git_branch,
                                started_at, last_activity_at, content_hash, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(s.source, s.source_session_id, projectId, s.account_id, s.parent, s.title, s.cwd, s.git_branch, s.started_at, s.last_activity_at, s.content_hash, now);
      rowId = Number(info.lastInsertRowid);
    }

    const insertMessage = db.prepare(
      `INSERT INTO messages(session_id, seq, role, kind, ts, text, tool_name, tool_input, tool_result, tool_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const index = searchRowWriter(db);

    index(rowId, 'title', -1, s.title);
    for (const m of s.messages) {
      if (m.kind === 'text') {
        insertMessage.run(rowId, m.seq, m.role, m.kind, m.ts, m.text, null, null, null, null);
        index(rowId, 'message', m.seq, m.text);
      } else {
        insertMessage.run(rowId, m.seq, m.role, m.kind, m.ts, null, m.tool_name, m.tool_input, m.tool_result, m.tool_status);
        index(rowId, 'tool', m.seq, `${m.tool_name} ${m.tool_input}`);
      }
    }

    // Subagent transcripts are covered by their parent's digest. A document is read as it is.
    if (s.parent === null && s.source !== 'doc') markDigestPending(db, rowId, now);

    pruneEmptyProjects(db);
    return { changed: true };
  })();
}

function removeSessions(db: Db, rowIds: number[]): number {
  forgetTags(db, rowIds);
  for (const id of rowIds) {
    const row = db.prepare('SELECT project_id, source FROM sessions WHERE id = ?').get(id) as { project_id: number; source: string } | undefined;
    // Whatever the state page says about this session is about to be untrue. A document never fed it.
    if (row && row.source !== 'doc') markStateDirty(db, row.project_id);
    removeContent(db, id);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(id); // its digest row goes with it
  }
  pruneEmptyProjects(db); // a removed project takes its state page with it
  return rowIds.length;
}

export function deleteSession(db: Db, source: string, id: string): number {
  return db.transaction((): number => {
    const rows = db
      .prepare('SELECT id FROM sessions WHERE source = ? AND (source_session_id = ? OR parent = ?)')
      .all(source, id, id) as { id: number }[];
    return removeSessions(db, rows.map((r) => r.id));
  })();
}

export function deleteProject(db: Db, key: string): number {
  return db.transaction((): number => {
    db.prepare('DELETE FROM project_merges WHERE project_key = ? OR into_key = ?').run(key, key);
    const rows = db
      .prepare('SELECT s.id FROM sessions s JOIN projects p ON p.id = s.project_id WHERE p.key = ?')
      .all(key) as { id: number }[];
    return removeSessions(db, rows.map((r) => r.id));
  })();
}

export interface Status {
  projects: number;
  /** Sessions and notes, not documents. */
  sessions: number;
  documents: number;
  messages: number;
  digests: Record<DigestStatus, number>;
  last_sync: { project: string; last_synced_at: string }[];
}

export function status(db: Db): Status {
  const n = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    projects: n('projects'),
    sessions: (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE source <> 'doc'").get() as { n: number }).n,
    documents: (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE source = 'doc'").get() as { n: number }).n,
    messages: n('messages'),
    digests: digestCounts(db),
    last_sync: db
      .prepare(
        `SELECT p.key AS project, MAX(s.synced_at) AS last_synced_at
         FROM projects p JOIN sessions s ON s.project_id = p.id GROUP BY p.id ORDER BY p.key`,
      )
      .all() as { project: string; last_synced_at: string }[],
  };
}

export const PAGE_BUDGET = 30000;

export interface ProjectSummary {
  key: string;
  name: string;
  /** Main sessions only. */
  session_count: number;
  /** Documents synced from the user's own notes files. */
  doc_count: number;
  last_activity_at: string | null;
  last_synced_at: string;
  /** The state page's one-sentence summary, or null before one is written. */
  summary: string | null;
}

export function listProjects(db: Db): ProjectSummary[] {
  return db
    .prepare(
      `SELECT p.key, p.name,
              SUM(CASE WHEN s.parent IS NULL AND s.source <> 'doc' THEN 1 ELSE 0 END) AS session_count,
              SUM(CASE WHEN s.source = 'doc' THEN 1 ELSE 0 END) AS doc_count,
              MAX(s.last_activity_at) AS last_activity_at,
              MAX(s.synced_at) AS last_synced_at,
              (SELECT summary FROM project_states ps WHERE ps.project_id = p.id) AS summary
       FROM projects p JOIN sessions s ON s.project_id = p.id
       GROUP BY p.id
       ORDER BY last_activity_at DESC, p.key`,
    )
    .all() as ProjectSummary[];
}

/**
 * Sessions per project per UTC day, by last activity, for the `days` days ending with the day of
 * `now`, oldest first. Notes files (source "doc") and sub-sessions are left out, as in listProjects.
 */
export function projectSessionsByDay(db: Db, now: string, days: number): Map<string, number[]> {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const from = new Date(today - (days - 1) * 86_400_000).toISOString();
  const to = new Date(today + 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT p.key, substr(s.last_activity_at, 1, 10) AS day, COUNT(*) AS n
       FROM sessions s JOIN projects p ON p.id = s.project_id
       WHERE s.parent IS NULL AND s.source <> 'doc' AND s.last_activity_at >= ? AND s.last_activity_at < ?
       GROUP BY p.key, day`,
    )
    .all(from, to) as { key: string; day: string; n: number }[];
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const i = Math.round((Date.parse(`${r.day}T00:00:00Z`) - Date.parse(from)) / 86_400_000);
    if (i < 0 || i >= days) continue;
    const series = out.get(r.key) ?? new Array<number>(days).fill(0);
    series[i] = (series[i] ?? 0) + r.n;
    out.set(r.key, series);
  }
  return out;
}

/** Keys of projects whose state page is out of date because a session changed after it was written. */
export function staleProjectKeys(db: Db): Set<string> {
  return new Set(
    (db.prepare('SELECT p.key FROM project_states ps JOIN projects p ON p.id = ps.project_id WHERE ps.dirty = 1').all() as { key: string }[]).map(
      (r) => r.key,
    ),
  );
}

export type Resolved = { ok: true; id: number; key: string } | { ok: false; candidates: string[] };

export function resolveProject(db: Db, input: string): Resolved {
  const all = db.prepare('SELECT id, key, name FROM projects ORDER BY key').all() as { id: number; key: string; name: string }[];
  const exact = all.find((p) => p.key === input);
  if (exact) return { ok: true, id: exact.id, key: exact.key };
  const wanted = input.trim().toLowerCase();
  const matches = all.filter((p) => p.key.toLowerCase() === wanted || p.name.toLowerCase() === wanted);
  if (matches.length === 1) return { ok: true, id: matches[0]!.id, key: matches[0]!.key };
  return { ok: false, candidates: (matches.length > 1 ? matches : all).map((p) => p.key) };
}

export interface SessionDigest {
  text: string;
  model: string;
  written_at: string;
  /** True when this text was written from an older version of the session. */
  stale: boolean;
}

/** A digest cut to its goal, for listing many sessions at once. */
export interface SessionGoal {
  goal: string;
  model: string;
  written_at: string;
  /** True when this goal was written from an older version of the session. */
  stale: boolean;
}

export interface SessionSummary<D = SessionDigest> {
  session_id: string;
  source: string;
  title: string;
  started_at: string | null;
  last_activity_at: string | null;
  git_branch: string | null;
  account_id: string | null;
  is_subagent: boolean;
  /** Null until a digest has been written. */
  digest: D | null;
  /** 'none' for subagent transcripts, which are covered by their parent's digest. */
  digest_status: DigestStatus | 'none';
  /** The computer's token label, or null when the server wrote it (or there is no digest). */
  digest_written_by: string | null;
  /** The model named on the digest, whether or not it has text. */
  digest_model: string | null;
}

interface SessionRow {
  id: number;
  source: string;
  source_session_id: string;
  title: string;
  started_at: string | null;
  last_activity_at: string | null;
  git_branch: string | null;
  account_id: string | null;
  parent: string | null;
  cwd: string | null;
  synced_at: string;
  project: string;
}

const SESSION_COLUMNS = `s.id, s.source, s.source_session_id, s.title, s.started_at, s.last_activity_at,
                         s.git_branch, s.account_id, s.parent, s.cwd, s.synced_at, p.key AS project`;

/** Longest goal a project view shows; a goal is meant to be a sentence or two. */
const GOAL_MAX = 500;

/** The goal from the digest's body, or from the "Goal:" line its text starts with. */
function goalOf(d: DigestRow & { text: string }): string {
  const goal = d.body?.goal ?? (d.text.split('\n', 1)[0] ?? '').replace(/^Goal:\s*/, '');
  return goal.length > GOAL_MAX ? goal.slice(0, GOAL_MAX - 1) + '…' : goal;
}

const fullDigest = (d: DigestRow & { text: string }): SessionDigest => ({ text: d.text, model: d.model ?? '', written_at: d.updated_at, stale: d.status !== 'ok' });
const goalDigest = (d: DigestRow & { text: string }): SessionGoal => ({ goal: goalOf(d), model: d.model ?? '', written_at: d.updated_at, stale: d.status !== 'ok' });

function summarise(db: Db, r: SessionRow): SessionSummary {
  return summariseWith(db, r, fullDigest);
}

function summariseWith<D>(db: Db, r: SessionRow, digestOf: (d: DigestRow & { text: string }) => D): SessionSummary<D> {
  const d = getDigest(db, r.id);
  return {
    session_id: publicId(r.source, r.source_session_id),
    source: r.source,
    title: r.title,
    started_at: r.started_at,
    last_activity_at: r.last_activity_at,
    git_branch: r.git_branch,
    account_id: r.account_id,
    is_subagent: r.parent !== null,
    digest: d && d.text !== null ? digestOf({ ...d, text: d.text }) : null,
    digest_status: d?.status ?? 'none',
    digest_written_by: d?.written_by ?? null,
    digest_model: d?.model ?? null,
  };
}

export interface ProjectStateView {
  summary: string;
  body: string;
  updated_at: string;
  /** True when a session was removed or moved since the page was written. */
  stale: boolean;
}

export interface DocumentSummary {
  session_id: string;
  /** Where the file sits under its synced folder, for example "knowledge/tickets/TICKET-1.md". */
  path: string;
  title: string;
  updated_at: string | null;
}

export interface ProjectView {
  key: string;
  name: string;
  /** Null before the first digest of the project has been written. */
  state: ProjectStateView | null;
  last_synced_at: string;
  /** Each session with only its digest's goal; get_session gives the full digest. */
  recent: SessionSummary<SessionGoal>[];
  /** The most recently changed documents. */
  documents: DocumentSummary[];
  document_count: number;
}

/** A document id is "<project key>#<path>"; the path is what a reader recognises. */
export function documentPath(id: string): string {
  const i = id.indexOf('#');
  return i < 0 ? id : id.slice(i + 1);
}

export function getProject(db: Db, projectId: number, sessions: number, documents: number = 30): ProjectView {
  const project = db.prepare('SELECT key, name FROM projects WHERE id = ?').get(projectId) as { key: string; name: string };
  const synced = db.prepare('SELECT MAX(synced_at) AS t FROM sessions WHERE project_id = ?').get(projectId) as { t: string };
  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM sessions s JOIN projects p ON p.id = s.project_id
       WHERE s.project_id = ? AND s.parent IS NULL AND s.source <> 'doc'
       ORDER BY s.last_activity_at DESC, s.id DESC LIMIT ?`,
    )
    .all(projectId, sessions) as SessionRow[];
  const docs = db
    .prepare(
      `SELECT source_session_id AS id, title, last_activity_at FROM sessions
       WHERE project_id = ? AND source = 'doc'
       ORDER BY last_activity_at DESC, source_session_id LIMIT ?`,
    )
    .all(projectId, documents) as { id: string; title: string; last_activity_at: string | null }[];
  const docCount = (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE project_id = ? AND source = 'doc'").get(projectId) as { n: number }).n;
  const page = getProjectState(db, projectId);
  const state: ProjectStateView | null = page ? { summary: page.summary, body: page.body, updated_at: page.updated_at, stale: page.dirty } : null;
  return {
    key: project.key,
    name: project.name,
    state,
    last_synced_at: synced.t,
    recent: rows.map((r) => summariseWith(db, r, goalDigest)),
    documents: docs.map((d) => ({ session_id: publicId('doc', d.id), path: documentPath(d.id), title: d.title, updated_at: d.last_activity_at })),
    document_count: docCount,
  };
}

/** A session's digest with its structured body, or null when the session or its digest is missing. */
export function getSessionDigest(db: Db, source: string, id: string): DigestRow | null {
  const row = db.prepare('SELECT id FROM sessions WHERE source = ? AND source_session_id = ?').get(source, id) as { id: number } | undefined;
  return row ? getDigest(db, row.id) : null;
}

export interface SessionPage {
  session: SessionSummary & { project: string; cwd: string | null; message_count: number; last_synced_at: string };
  messages: Message[];
  /** The seq to pass as from_seq for the next page, or null at the end. */
  next_seq: number | null;
}

interface MessageRow {
  seq: number;
  role: 'user' | 'assistant';
  kind: 'text' | 'tool_call';
  ts: string | null;
  text: string | null;
  tool_name: string | null;
  tool_input: string | null;
  tool_result: string | null;
  tool_status: 'ok' | 'error' | null;
}

function toMessage(r: MessageRow): Message {
  if (r.kind === 'text') return { seq: r.seq, role: r.role, kind: 'text', ts: r.ts, text: r.text ?? '' };
  return {
    seq: r.seq,
    role: 'assistant',
    kind: 'tool_call',
    ts: r.ts,
    tool_name: r.tool_name ?? '',
    tool_input: r.tool_input ?? '',
    tool_result: r.tool_result ?? '',
    tool_status: r.tool_status ?? 'ok',
  };
}

function size(m: Message): number {
  return m.kind === 'text' ? m.text.length : m.tool_name.length + m.tool_input.length + m.tool_result.length;
}

export function getSessionPage(db: Db, source: string, id: string, fromSeq: number, budget: number = PAGE_BUDGET): SessionPage | null {
  const row = db
    .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.source = ? AND s.source_session_id = ?`)
    .get(source, id) as SessionRow | undefined;
  if (!row) return null;
  const total = (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(row.id) as { n: number }).n;

  const messages: Message[] = [];
  let used = 0;
  let next: number | null = null;
  const rows = db.prepare('SELECT * FROM messages WHERE session_id = ? AND seq >= ? ORDER BY seq').iterate(row.id, fromSeq) as IterableIterator<MessageRow>;
  for (const r of rows) {
    const m = toMessage(r);
    // A page always holds at least one message, so an oversized message cannot stall the reader.
    if (messages.length > 0 && used + size(m) > budget) {
      next = m.seq;
      break;
    }
    messages.push(m);
    used += size(m);
  }

  return {
    session: { ...summarise(db, row), project: row.project, cwd: row.cwd, message_count: total, last_synced_at: row.synced_at },
    messages,
    next_seq: next,
  };
}

/** The cleaned messages of a stored session, in order. */
export function loadMessages(db: Db, sessionRowId: number): Message[] {
  const rows = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq').all(sessionRowId) as {
    seq: number;
    role: 'user' | 'assistant';
    kind: 'text' | 'tool_call';
    ts: string | null;
    text: string | null;
    tool_name: string | null;
    tool_input: string | null;
    tool_result: string | null;
    tool_status: 'ok' | 'error' | null;
  }[];
  return rows.map((r) =>
    r.kind === 'text'
      ? { seq: r.seq, role: r.role, kind: 'text', ts: r.ts, text: r.text ?? '' }
      : {
          seq: r.seq,
          role: 'assistant',
          kind: 'tool_call',
          ts: r.ts,
          tool_name: r.tool_name ?? '',
          tool_input: r.tool_input ?? '',
          tool_result: r.tool_result ?? '',
          tool_status: r.tool_status ?? 'ok',
        },
  );
}

/** Stores an upload and the summary that came with it, in one transaction. */
export function storeUpload(db: Db, s: HashedSession, digest: UploadDigest | undefined, writtenBy: string, now: string): { changed: boolean } {
  return db.transaction((): { changed: boolean } => {
    const { changed } = upsertSession(db, s, now);
    // A summary only belongs to a main session. A retry after a network error sends it again for an unchanged one.
    if (digest !== undefined && s.parent === null && s.source !== 'doc') {
      const row = db.prepare('SELECT id FROM sessions WHERE source = ? AND source_session_id = ?').get(s.source, s.source_session_id) as { id: number };
      saveComputerOutcome(db, row.id, s.content_hash, digest, writtenBy, now);
    }
    return { changed };
  })();
}

/** A stored session as the collector uploaded it, or null. */
export function getStoredSession(db: Db, source: string, id: string): HashedSession | null {
  const row = db
    .prepare(
      `SELECT s.id, s.account_id, s.parent, s.title, s.cwd, s.git_branch, s.started_at, s.last_activity_at, s.content_hash, p.key AS project_key
       FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.source = ? AND s.source_session_id = ?`,
    )
    .get(source, id) as (Omit<HashedSession, 'source' | 'source_session_id' | 'messages'> & { id: number }) | undefined;
  if (!row) return null;
  const { id: rowId, ...rest } = row;
  return { source: source as HashedSession['source'], source_session_id: id, ...rest, messages: loadMessages(db, rowId) };
}

export interface ProjectDigestRow {
  source: string;
  id: string;
  content_hash: string;
  last_activity_at: string | null;
  status: DigestStatus | null;
  model: string | null;
  written_by: string | null;
  summary_to_follow: boolean;
}

/** The main sessions of a project with who wrote each digest, for deciding what to rewrite. Null for an unknown project. */
export function listProjectDigests(db: Db, key: string): ProjectDigestRow[] | null {
  const project = db.prepare('SELECT id FROM projects WHERE key = ?').get(key) as { id: number } | undefined;
  if (!project) return null;
  const rows = db
    .prepare(
      `SELECT s.source, s.source_session_id AS id, s.content_hash, s.last_activity_at, d.status, d.model, d.written_by, d.summary_to_follow
       FROM sessions s LEFT JOIN digests d ON d.session_id = s.id
       WHERE s.project_id = ? AND s.parent IS NULL AND s.source NOT IN ('doc', 'note')
       ORDER BY s.last_activity_at DESC, s.id`,
    )
    .all(project.id) as (Omit<ProjectDigestRow, 'summary_to_follow'> & { summary_to_follow: number | null })[];
  return rows.map((r) => ({ ...r, summary_to_follow: r.summary_to_follow === 1 }));
}
