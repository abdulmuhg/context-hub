import { beforeEach, describe, expect, it } from 'vitest';
import { browse, MARK_END, MARK_START, type BrowseOptions } from '../src/browse.js';
import { openDb, type Db } from '../src/db.js';
import { saveDigest } from '../src/digest-store.js';
import { saveNote } from '../src/notes.js';
import { resolveProject, upsertSession } from '../src/store.js';
import { makeSession, text } from './helpers.js';

const NOW = '2026-10-11T00:00:00.000Z';
let db: Db;

const run = (query: string, over: Partial<BrowseOptions> = {}) => browse(db, { query, offset: 0, limit: 20, ...over });
const ids = (query: string, over: Partial<BrowseOptions> = {}): string[] => run(query, over).hits.map((h) => h.session_id);

function add(id: string, title: string, message: string, over: Parameters<typeof makeSession>[0] = {}): void {
  upsertSession(db, makeSession({ source_session_id: id, title, messages: [text(0, 'user', 'hello'), text(1, 'assistant', message)], ...over }), NOW);
}
function digest(id: string, goal: string): void {
  const row = db.prepare('SELECT id, content_hash FROM sessions WHERE source_session_id = ?').get(id) as { id: number; content_hash: string };
  saveDigest(db, { sessionRowId: row.id, hash: row.content_hash, model: 'm', body: { goal, done: [], decisions: [], open_items: [], key_refs: [] }, text: `Goal: ${goal}`, now: NOW });
}

beforeEach(() => {
  db = openDb(':memory:');
});

describe('browse', () => {
  it('matches the start of a word, but a quoted phrase only as written', () => {
    add('a', 'Rotating credentials', 'nothing');
    expect(ids('rotat cred')).toEqual(['claude-code:a']);
    expect(ids('"rotat cred"')).toEqual([]);
    expect(ids('"rotating credentials"')).toEqual(['claude-code:a']);
  });

  it('matches a word of one or two letters only as written', () => {
    add('a', 'UI polish', 'nothing');
    add('b', 'Uint parsing', 'nothing');
    expect(ids('ui')).toEqual(['claude-code:a']);
    expect(ids('uin')).toEqual(['claude-code:b']);
  });

  it('lists a session once, however many of its messages match, at the best of them', () => {
    add('a', 'One', 'x', { messages: [text(0, 'user', 'kiwi'), text(1, 'assistant', 'kiwi kiwi kiwi'), text(2, 'user', 'a long line about many other things and one kiwi')] });
    const { hits, more } = run('kiwi');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ session_id: 'claude-code:a', seq: 1, all_words: true });
    expect(hits[0]!.snippet).toContain(`${MARK_START}kiwi${MARK_END}`);
    expect(more).toBe(false);
  });

  it('puts sessions with only some of the words after the ones with all of them', () => {
    add('some', 'Dashboard colours', 'nothing');
    add('all', 'Other', 'the dashboard revamp is done');
    expect(run('dashboard revamp').hits.map((h) => [h.session_id, h.all_words])).toEqual([
      ['claude-code:all', true],
      ['claude-code:some', false],
    ]);
  });

  it('looks for some of the words in digests and titles, not in messages', () => {
    add('digest', 'Other', 'nothing');
    digest('digest', 'Pick dashboard colours');
    add('message', 'Another', 'a dashboard was mentioned');
    expect(ids('dashboard revamp')).toEqual(['claude-code:digest']);
  });

  it('gives the goal of a digest and no message position for a digest match', () => {
    add('a', 'x', 'nothing');
    digest('a', 'Swap the kiwi');
    expect(run('kiwi').hits[0]).toMatchObject({ goal: 'Swap the kiwi', seq: null });
  });

  it('filters by project, type and date', () => {
    add('old', 'kiwi', 'x', { last_activity_at: '2026-09-01T00:00:00.000Z' });
    add('beta', 'kiwi', 'x', { project_key: 'local:beta' });
    add('beta#notes/a.md', 'kiwi', 'x', { source: 'doc', project_key: 'local:beta' });
    saveNote(db, { project: 'alpha', title: 'kiwi', text: 'a note' }, NOW);
    const beta = resolveProject(db, 'local:beta');
    if (!beta.ok) throw new Error('expected a match');
    expect(ids('kiwi', { projectIds: [beta.id], type: 'session' })).toEqual(['claude-code:beta']);
    expect(ids('kiwi', { type: 'doc' })).toEqual(['doc:beta#notes/a.md']);
    expect(ids('kiwi', { type: 'note' })).toHaveLength(1);
    expect(ids('kiwi', { type: 'session', since: '2026-10-01' })).toEqual(['claude-code:beta']);
  });

  it('pages through the results without repeating or losing one', () => {
    for (let i = 0; i < 7; i++) add(`s${i}`, i < 4 ? 'red kiwi' : 'kiwi', 'x');
    const pages = [0, 3, 6].map((offset) => run('red kiwi', { offset, limit: 3 }));
    expect(new Set(pages.flatMap((p) => p.hits.map((h) => h.session_id))).size).toBe(7);
    expect(pages.map((p) => p.more)).toEqual([true, true, false]);
  });

  it('with no words, lists main sessions newest first', () => {
    add('a', 'one', 'x', { last_activity_at: '2026-10-01T00:00:00.000Z' });
    add('b', 'two', 'x', { last_activity_at: '2026-10-05T00:00:00.000Z' });
    add('b/agent', 'sub', 'x', { parent: 'b', last_activity_at: '2026-10-06T00:00:00.000Z' });
    expect(ids('')).toEqual(['claude-code:b', 'claude-code:a']);
    expect(ids(' - ')).toEqual(['claude-code:b', 'claude-code:a']);
    expect(run('', { limit: 1 }).more).toBe(true);
  });

  it.each(['AND', 'kiwi OR', 'NEAR/2 (', '*', '"', '^x body:y', 'a"b', "'; --", 'c++', 'кiwi 鍵'])('takes %s as plain words', (query) => {
    add('a', 'kiwi', 'x');
    expect(() => run(query)).not.toThrow();
  });
});
