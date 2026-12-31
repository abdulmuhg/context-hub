import type { DigestBody } from '@context-hub/core';
import { createHash } from 'node:crypto';
import type { Db } from './db.js';
import { findTags, repoNames, RULES_VERSION, toolFinder, toolTag, type FoundTag, type TagKind, type ToolWord } from './tag-rules.js';

export interface Tag {
  id: number;
  kind: TagKind;
  label: string;
}

const ownWords = (db: Db): ToolWord[] => db.prepare('SELECT word, label FROM tag_words ORDER BY word').all() as ToolWord[];

/**
 * Tags the sessions whose summary is new or changed since they were last tagged, or all of them
 * after a rule or a word changed. Pages that show tags call it first, so nothing has to run while
 * sessions are being uploaded. With nothing to do it is one query.
 */
export function refreshTags(db: Db): number {
  const own = ownWords(db);
  const rules = createHash('sha256').update(JSON.stringify([RULES_VERSION, own])).digest('hex').slice(0, 12);
  const due = db
    .prepare(
      `SELECT s.id, p.key AS project, s.title, d.body, d.text, ? || ' ' || d.saved_seq || ' ' || d.updated_at || ' ' || s.project_id AS stamp
       FROM digests d JOIN sessions s ON s.id = d.session_id JOIN projects p ON p.id = s.project_id
       LEFT JOIN session_tagged t ON t.session_id = s.id
       WHERE d.text IS NOT NULL AND t.stamp IS NOT ? || ' ' || d.saved_seq || ' ' || d.updated_at || ' ' || s.project_id`,
    )
    .all(rules, rules) as { id: number; project: string; title: string; body: string | null; text: string; stamp: string }[];
  if (due.length === 0) return 0;

  const tools = toolFinder(own);
  const repos = repoNames((db.prepare('SELECT key FROM projects').all() as { key: string }[]).map((p) => p.key));
  const insertTag = db.prepare('INSERT INTO tags(kind, key, label) VALUES (?, ?, ?) ON CONFLICT(kind, key) DO NOTHING');
  const tagId = db.prepare('SELECT id FROM tags WHERE kind = ? AND key = ?');
  const link = db.prepare('INSERT OR IGNORE INTO session_tags(session_id, tag_id) VALUES (?, ?)');
  const clear = db.prepare('DELETE FROM session_tags WHERE session_id = ?');
  const done = db.prepare('INSERT INTO session_tagged(session_id, stamp) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET stamp = excluded.stamp');
  const ids = new Map<string, number>();
  const idOf = (t: FoundTag): number => {
    const known = ids.get(`${t.kind} ${t.key}`);
    if (known !== undefined) return known;
    insertTag.run(t.kind, t.key, t.label);
    const { id } = tagId.get(t.kind, t.key) as { id: number };
    ids.set(`${t.kind} ${t.key}`, id);
    return id;
  };
  db.transaction(() => {
    for (const s of due) {
      const refs = s.body === null ? [] : ((JSON.parse(s.body) as DigestBody).key_refs ?? []);
      clear.run(s.id);
      for (const t of findTags({ project: s.project, text: `${s.title}\n${s.text}`, refs }, tools, repos)) link.run(s.id, idOf(t));
      done.run(s.id, s.stamp);
    }
    pruneTags(db);
  })();
  return due.length;
}

/**
 * Drops tags no session has any more. A file, link, ticket or pull request goes even when it was
 * renamed or removed, since its name came from the session; a tool the owner changed stays.
 */
export function pruneTags(db: Db): void {
  db.prepare(
    `DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM session_tags)
       AND id NOT IN (SELECT into_id FROM tags WHERE into_id IS NOT NULL)
       AND (kind NOT IN ('tool', 'topic') OR (hidden = 0 AND into_id IS NULL AND renamed = 0))`,
  ).run();
}

/** Takes sessions' tags away with the summaries they were read from. */
export function forgetTags(db: Db, sessionRowIds: number[]): void {
  const tags = db.prepare('DELETE FROM session_tags WHERE session_id = ?');
  const tagged = db.prepare('DELETE FROM session_tagged WHERE session_id = ?');
  let had = 0;
  for (const id of sessionRowIds) {
    had += tags.run(id).changes;
    tagged.run(id);
  }
  if (had > 0) pruneTags(db);
}

export interface TagRow extends Tag {
  hidden: boolean;
  /** The tag this one is shown as, or null. */
  into_id: number | null;
}

export function getTag(db: Db, id: number): TagRow | null {
  const row = db.prepare('SELECT id, kind, label, hidden, into_id FROM tags WHERE id = ?').get(id) as (Omit<TagRow, 'hidden'> & { hidden: number }) | undefined;
  return row ? { ...row, hidden: row.hidden === 1 } : null;
}

export interface TagCount extends Tag {
  sessions: number;
  projects: number;
}

const COUNTS = `SELECT v.tag_id AS id, v.kind, v.label, COUNT(DISTINCT v.session_id) AS sessions, COUNT(DISTINCT COALESCE(m.into_key, p.key)) AS projects
  FROM shown_tags v JOIN sessions s ON s.id = v.session_id JOIN projects p ON p.id = s.project_id
  LEFT JOIN project_merges m ON m.project_key = p.key AND m.into_key IN (SELECT key FROM projects)`;

/** The tags of these kinds that at least `min` sessions have, most projects first. */
export function listTags(db: Db, kinds: TagKind[], min: number, limit: number): TagCount[] {
  return db
    .prepare(
      `${COUNTS} WHERE v.kind IN (${kinds.map(() => '?').join(', ')}) GROUP BY v.tag_id HAVING sessions >= ?
       ORDER BY projects DESC, sessions DESC, v.label LIMIT ?`,
    )
    .all(...kinds, min, limit) as TagCount[];
}

export const listHidden = (db: Db): Tag[] => db.prepare('SELECT id, kind, label FROM tags WHERE hidden = 1 AND into_id IS NULL ORDER BY label').all() as Tag[];
/** The tags shown as this one. */
export const listMergedTags = (db: Db, id: number): Tag[] => db.prepare('SELECT id, kind, label FROM tags WHERE into_id = ? ORDER BY label').all(id) as Tag[];

/** Tags of one session with how many sessions have each: tools first, then the things only a few share. */
export function sessionTags(db: Db, sessionRowId: number): (Tag & { sessions: number })[] {
  return db
    .prepare(
      `SELECT DISTINCT v.tag_id AS id, v.kind, v.label, (SELECT COUNT(DISTINCT o.session_id) FROM shown_tags o WHERE o.tag_id = v.tag_id) AS sessions
       FROM shown_tags v WHERE v.session_id = ?
       ORDER BY CASE v.kind WHEN 'topic' THEN 0 WHEN 'tool' THEN 1 WHEN 'ticket' THEN 2 WHEN 'pr' THEN 3 ELSE 4 END, v.label`,
    )
    .all(sessionRowId) as (Tag & { sessions: number })[];
}

/** Name length for a tag or a word the owner types. */
export const TAG_LABEL_MAX = 60;

const cleanLabel = (raw: string): string | null => {
  const s = Array.from(raw, (c) => (c < ' ' || c === '\x7f' ? ' ' : c)).join('').replace(/\s+/g, ' ').trim();
  return s === '' || s.length > TAG_LABEL_MAX ? null : s;
};

export function renameTag(db: Db, id: number, raw: string): boolean {
  const label = cleanLabel(raw);
  return label !== null && db.prepare('UPDATE tags SET label = ?, renamed = 1 WHERE id = ?').run(label, id).changes > 0;
}

export const hideTag = (db: Db, id: number, hidden: boolean): boolean => db.prepare('UPDATE tags SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id).changes > 0;

/** Shows one tag as another of the same kind from now on, with the tags already shown as it. */
export function mergeTags(db: Db, id: number, into: number): boolean {
  return db.transaction((): boolean => {
    const from = getTag(db, id);
    const to = getTag(db, into);
    if (from === null || to === null || from.kind !== to.kind) return false;
    const root = to.into_id ?? to.id;
    if (root === id) return false;
    db.prepare('UPDATE tags SET into_id = ? WHERE id = ? OR into_id = ?').run(root, id, id);
    return true;
  })();
}

export const separateTag = (db: Db, id: number): boolean => db.prepare('UPDATE tags SET into_id = NULL WHERE id = ? AND into_id IS NOT NULL').run(id).changes > 0;

/** Adds a tool, or more words for one, to look for in every session. Gives the tag's id, or null when the name or a word can't be used. */
export function addTool(db: Db, name: string, words: string, now: string): number | null {
  const label = cleanLabel(name);
  if (label === null) return null;
  const all = [name, ...words.split(',')].map(cleanLabel).filter((w): w is string => w !== null && /[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(w));
  if (all.length === 0) return null;
  return db.transaction((): number => {
    const tag = toolTag(label);
    const save = db.prepare('INSERT INTO tag_words(word, label, created_at) VALUES (?, ?, ?) ON CONFLICT(word) DO UPDATE SET label = excluded.label');
    for (const w of all) save.run(w.toLowerCase(), label, now);
    db.prepare("INSERT INTO tags(kind, key, label, renamed) VALUES ('tool', ?, ?, 1) ON CONFLICT(kind, key) DO UPDATE SET hidden = 0").run(tag.key, label);
    return (db.prepare("SELECT id FROM tags WHERE kind = 'tool' AND key = ?").get(tag.key) as { id: number }).id;
  })();
}
