import type { Db } from './db.js';
import { listProjects, type ProjectSummary } from './store.js';

/** Each older name with the project it is shown under, for projects that both still exist. */
export function mergedInto(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT m.project_key, m.into_key FROM project_merges m
       JOIN projects a ON a.key = m.project_key JOIN projects b ON b.key = m.into_key`,
    )
    .all() as { project_key: string; into_key: string }[];
  return new Map(rows.map((r) => [r.project_key, r.into_key]));
}

export interface ProjectMember {
  id: number;
  key: string;
}

/** The project a key is shown under, then its older names. */
export function projectFamily(db: Db, key: string): ProjectMember[] {
  const merged = mergedInto(db);
  const main = merged.get(key) ?? key;
  const older = [...merged].filter(([, into]) => into === main).map(([k]) => k);
  const byKey = db.prepare('SELECT id, key FROM projects WHERE key = ?');
  return [main, ...older.sort()].flatMap((k) => (byKey.get(k) as ProjectMember | undefined) ?? []);
}

const exists = (db: Db, key: string): boolean => db.prepare('SELECT 1 FROM projects WHERE key = ?').get(key) !== undefined;

/**
 * Shows `older` under `key` from now on, with any older names of its own. False when either is
 * not a project, or when they are already one.
 */
export function mergeProject(db: Db, older: string, key: string, now: string): boolean {
  return db.transaction((): boolean => {
    if (!exists(db, older) || !exists(db, key)) return false;
    const main = mergedInto(db).get(key) ?? key;
    if (main === older) return false;
    // A project that takes an older name is a main one: a row left from when its own main project existed goes.
    db.prepare('DELETE FROM project_merges WHERE project_key = ?').run(main);
    db.prepare('UPDATE project_merges SET into_key = ? WHERE into_key = ?').run(main, older);
    db.prepare(
      `INSERT INTO project_merges(project_key, into_key, created_at) VALUES (?, ?, ?)
       ON CONFLICT(project_key) DO UPDATE SET into_key = excluded.into_key, created_at = excluded.created_at`,
    ).run(older, main, now);
    return true;
  })();
}

/** Shows an older name as its own project again. False when it was not merged. */
export function separateProject(db: Db, older: string): boolean {
  return db.prepare('DELETE FROM project_merges WHERE project_key = ?').run(older).changes > 0;
}

export interface MergedProject extends ProjectSummary {
  /** Keys of the older names counted in, or empty. */
  older: string[];
}

const newer = (a: string | null, b: string | null): string | null => (a === null || (b !== null && b > a) ? b : a);

/** `listProjects` with each older name counted into its project, newest activity first. */
export function listMergedProjects(db: Db): MergedProject[] {
  const merged = mergedInto(db);
  const all = new Map(listProjects(db).map((p): [string, MergedProject] => [p.key, { ...p, older: [] }]));
  for (const [older, key] of merged) {
    const from = all.get(older);
    const into = all.get(key);
    if (from === undefined || into === undefined) continue;
    into.session_count += from.session_count;
    into.doc_count += from.doc_count;
    into.last_activity_at = newer(into.last_activity_at, from.last_activity_at);
    into.last_synced_at = newer(into.last_synced_at, from.last_synced_at)!;
    into.summary ??= from.summary;
    into.older.push(older);
    all.delete(older);
  }
  return [...all.values()].sort((a, b) => (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '') || a.key.localeCompare(b.key));
}
