import type { Db } from './db.js';
import { getDigest } from './digest-store.js';
import { searchTerms, TIERS } from './search.js';
import { publicId } from './store.js';

/** What a person is looking for: assistant sessions, saved notes, or documents synced from their notes files. */
export type BrowseType = 'session' | 'note' | 'doc';

export interface BrowseOptions {
  query: string;
  /** Only these projects: one, or one and its older names. */
  projectIds?: number[];
  /** Only sessions with this tag. */
  tagId?: number;
  type?: BrowseType;
  /** YYYY-MM-DD, inclusive. */
  since?: string;
  offset: number;
  limit: number;
}

export interface BrowseHit {
  session_id: string;
  project: string;
  source: string;
  title: string;
  /** What the session set out to do, from its digest. Null when it has none. */
  goal: string | null;
  last_activity_at: string | null;
  is_subagent: boolean;
  /** Position of the message that matched. Null for a title or digest match, and in the newest-first listing. */
  seq: number | null;
  /** The text around the match, with each matched word between MARK_START and MARK_END. Null in the newest-first listing. */
  snippet: string | null;
  /** False when only some of the words matched. */
  all_words: boolean;
}

export interface BrowseResult {
  hits: BrowseHit[];
  more: boolean;
}

export const MARK_START = '\x02';
export const MARK_END = '\x03';

/** Shorter words match only as written: "ui" should not find "uint" or "uid". */
const MIN_PREFIX = 3;
/** More words than this would only slow the search down. */
const MAX_TERMS = 12;

interface Row {
  id: number;
  source: string;
  source_session_id: string;
  title: string;
  last_activity_at: string | null;
  parent: string | null;
  project: string;
  kind: string | null;
  seq: number | null;
  snippet: string | null;
}

const COLUMNS = 's.id, s.source, s.source_session_id, s.title, s.last_activity_at, s.parent, p.key AS project';

function scope(opts: BrowseOptions): { where: string[]; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.projectIds !== undefined) {
    where.push(`s.project_id IN (${opts.projectIds.map(() => '?').join(', ')})`);
    params.push(...opts.projectIds);
  }
  if (opts.tagId !== undefined) {
    where.push('s.id IN (SELECT session_id FROM shown_tags WHERE tag_id = ?)');
    params.push(opts.tagId);
  }
  if (opts.type === 'session') where.push("s.source NOT IN ('note', 'doc')");
  else if (opts.type !== undefined) {
    where.push('s.source = ?');
    params.push(opts.type);
  }
  if (opts.since !== undefined) {
    where.push('substr(s.last_activity_at, 1, 10) >= ?');
    params.push(opts.since);
  }
  return { where, params };
}

/** With no words: everything in scope, newest first. Sub-sessions are covered by their parent. */
function newest(db: Db, opts: BrowseOptions): Row[] {
  const { where, params } = scope(opts);
  return db
    .prepare(
      `SELECT ${COLUMNS}, NULL AS kind, NULL AS seq, NULL AS snippet
       FROM sessions s JOIN projects p ON p.id = s.project_id
       WHERE ${['s.parent IS NULL', ...where].join(' AND ')}
       ORDER BY s.last_activity_at DESC, s.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, opts.limit + 1, opts.offset) as Row[];
}

/**
 * Search for a person, one hit per session. It is looser than `search`, which answers assistants:
 * a word of three letters or more also matches the start of a longer one, and sessions whose digest or title holds only some
 * of the words follow the ones that hold them all.
 */
export function browse(db: Db, opts: BrowseOptions): BrowseResult {
  // A term with no letter or digit has nothing the index could match.
  const terms = searchTerms(opts.query)
    .filter((t) => /[\p{L}\p{N}]/u.test(t.text))
    .slice(0, MAX_TERMS)
    .map((t) => (t.quoted || t.text.length < MIN_PREFIX ? `"${t.text}"` : `"${t.text}"*`));
  if (terms.length === 0) {
    const rows = newest(db, opts);
    return { hits: rows.slice(0, opts.limit).map((r) => toHit(db, r, true)), more: rows.length > opts.limit };
  }

  const { where, params } = scope(opts);
  const matches = db.prepare(
    `SELECT ${COLUMNS}, search_index.kind AS kind, search_index.seq AS seq,
            snippet(search_index, 0, '${MARK_START}', '${MARK_END}', '…', 24) AS snippet
     FROM search_index
     JOIN sessions s ON s.id = CAST(search_index.session_id AS INTEGER)
     JOIN projects p ON p.id = s.project_id
     WHERE ${['search_index MATCH ?', "rank MATCH 'bm25(1.0, 0.0)'", ...where].join(' AND ')}
     ORDER BY rank`,
  );
  const wanted = opts.offset + opts.limit + 1;
  const found = new Map<number, { row: Row; all: boolean }>();
  const collect = (expression: string, tiers: string[], all: boolean): void => {
    for (const kinds of tiers) {
      if (found.size >= wanted) return;
      for (const row of matches.iterate(`body : ( ${expression} ) AND ${kinds}`, ...params) as IterableIterator<Row>) {
        if (!found.has(row.id)) found.set(row.id, { row, all });
        if (found.size >= wanted) return;
      }
    }
  };
  collect(terms.join(' AND '), TIERS, true);
  // Some of the words, in digests and titles only: in the messages a common word would match nearly everything.
  if (terms.length > 1) collect(terms.join(' OR '), TIERS.slice(0, 2), false);

  const all = [...found.values()];
  return {
    hits: all.slice(opts.offset, opts.offset + opts.limit).map((f) => toHit(db, f.row, f.all)),
    more: all.length >= wanted,
  };
}

function toHit(db: Db, r: Row, allWords: boolean): BrowseHit {
  return {
    session_id: publicId(r.source, r.source_session_id),
    project: r.project,
    source: r.source,
    title: r.title,
    goal: getDigest(db, r.id)?.body?.goal ?? null,
    last_activity_at: r.last_activity_at,
    is_subagent: r.parent !== null,
    seq: r.kind === 'message' || r.kind === 'tool' ? Number(r.seq) : null,
    snippet: r.snippet,
    all_words: allWords,
  };
}
