import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { listMergedProjects, mergedInto, mergeProject, projectFamily, separateProject } from '../src/project-merges.js';
import { deleteProject, listProjects, upsertSession } from '../src/store.js';
import { makeSession } from './helpers.js';

const NOW = '2026-10-11T12:00:00.000Z';
const key = (name: string): string => `github.com/me/${name}`;

let db: Db;
const add = (name: string, id = name, day = '01', over: Parameters<typeof makeSession>[0] = {}): void => {
  upsertSession(db, makeSession({ project_key: key(name), source_session_id: id, last_activity_at: `2026-10-${day}T11:00:00.000Z`, ...over }), NOW);
};
const merge = (older: string, into: string): boolean => mergeProject(db, key(older), key(into), NOW);
const family = (name: string): string[] => projectFamily(db, key(name)).map((m) => m.key);

beforeEach(() => {
  db = openDb(':memory:');
  add('new', 'n1', '05');
  add('old', 'o1', '07');
  add('older', 'x1', '02');
});

describe('merging project names', () => {
  it('counts an older name into its project and takes it off the list', () => {
    add('old', 'o2', '03');
    add('old', `${key('old')}#a.md`, '01', { source: 'doc' });
    expect(merge('old', 'new')).toBe(true);
    const list = listMergedProjects(db);
    expect(list.map((p) => p.key)).toEqual([key('new'), key('older')]);
    expect(list[0]).toMatchObject({ session_count: 3, doc_count: 1, last_activity_at: '2026-10-07T11:00:00.000Z', older: [key('old')] });
  });

  it('leaves what is stored, and what assistants see, as it was', () => {
    const before = listProjects(db);
    merge('old', 'new');
    expect(listProjects(db)).toEqual(before);
  });

  it('gives the same family from either name', () => {
    merge('old', 'new');
    expect(family('new')).toEqual([key('new'), key('old')]);
    expect(family('old')).toEqual([key('new'), key('old')]);
    expect(family('older')).toEqual([key('older')]);
  });

  it('brings along the older names of what is merged, and never nests', () => {
    merge('older', 'old');
    merge('old', 'new');
    expect(family('older')).toEqual([key('new'), key('old'), key('older')]);
    expect([...mergedInto(db).values()]).toEqual([key('new'), key('new')]);
  });

  it('merging into an older name merges into its project', () => {
    merge('old', 'new');
    expect(merge('older', 'old')).toBe(true);
    expect(family('new')).toEqual([key('new'), key('old'), key('older')]);
  });

  it('refuses itself, a circle and a project that does not exist', () => {
    merge('old', 'new');
    expect(merge('new', 'new')).toBe(false);
    expect(merge('new', 'old')).toBe(false);
    expect(merge('nope', 'new')).toBe(false);
    expect(merge('old', 'nope')).toBe(false);
    expect(family('new')).toEqual([key('new'), key('old')]);
  });

  it('separates again', () => {
    merge('old', 'new');
    expect(separateProject(db, key('old'))).toBe(true);
    expect(separateProject(db, key('old'))).toBe(false);
    expect(listMergedProjects(db)).toHaveLength(3);
  });

  it('shows an older name on its own when its project is gone, and lets it take names', () => {
    merge('old', 'new');
    db.prepare("DELETE FROM sessions WHERE source_session_id = 'n1'").run();
    db.prepare('DELETE FROM projects WHERE key = ?').run(key('new'));
    expect(listMergedProjects(db).map((p) => p.key)).toEqual([key('old'), key('older')]);
    expect(merge('older', 'old')).toBe(true);
    add('new', 'n2');
    expect(family('old')).toEqual([key('old'), key('older')]);
  });

  it('forgets a deleted project’s names', () => {
    merge('old', 'new');
    deleteProject(db, key('old'));
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_merges').get()).toEqual({ n: 0 });
  });
});
