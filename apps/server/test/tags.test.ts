import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { markSummaryToFollow, saveDigest } from '../src/digest-store.js';
import { createConnectCode } from '../src/oauth/store.js';
import { mergeProject } from '../src/project-merges.js';
import { projectTags, relatedSessions } from '../src/related.js';
import { deleteSession, upsertSession } from '../src/store.js';
import { addTool, hideTag, listTags, mergeTags, refreshTags, renameTag, separateTag, sessionTags } from '../src/tags.js';
import type { WebConfig } from '../src/web/routes.js';
import { makeSession, startServer } from './helpers.js';

const NOW = '2026-10-11T12:00:00.000Z';
const key = (name: string): string => `github.com/me/${name}`;

let db: Db;
const rowId = (id: string): number => (db.prepare('SELECT id FROM sessions WHERE source_session_id = ?').get(id) as { id: number }).id;
/** Stores a session with a summary that says `goal`. */
function add(id: string, goal: string, project = 'alpha', refs: string[] = []): void {
  upsertSession(db, makeSession({ source_session_id: id, project_key: key(project), title: `Session ${id}` }), NOW);
  summarise(id, goal, refs);
}
function summarise(id: string, goal: string, refs: string[] = []): void {
  const { content_hash } = db.prepare('SELECT content_hash FROM sessions WHERE source_session_id = ?').get(id) as { content_hash: string };
  const body = { goal, done: [], decisions: [], open_items: [], key_refs: refs };
  saveDigest(db, { sessionRowId: rowId(id), hash: content_hash, model: 'm', body, text: `Goal: ${goal}`, now: NOW });
}
const tagsOf = (id: string): string[] => sessionTags(db, rowId(id)).map((t) => t.label);
const tool = (label: string): number => (db.prepare("SELECT id FROM tags WHERE kind = 'tool' AND label = ?").get(label) as { id: number }).id;

beforeEach(() => {
  db = openDb(':memory:');
});

describe('refreshTags', () => {
  it('tags each summary once, and again when it changes', () => {
    add('a', 'Move Redis to Postgres');
    add('b', 'Nothing special');
    expect(refreshTags(db)).toBe(2);
    expect(refreshTags(db)).toBe(0);
    expect(tagsOf('a')).toEqual(['Postgres', 'Redis']);
    summarise('a', 'Only Postgres now');
    expect(refreshTags(db)).toBe(1);
    expect(tagsOf('a')).toEqual(['Postgres']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM tags WHERE label = 'Redis'").get()).toEqual({ n: 0 });
  });

  it('leaves a session with no summary alone until it has one', () => {
    upsertSession(db, makeSession({ source_session_id: 'x', title: 'Redis' }), NOW);
    expect(refreshTags(db)).toBe(0);
  });

  it('a session that is deleted, or whose summary is taken away, takes its tags with it', () => {
    add('a', 'See https://example.com/private-plan', 'alpha', ['src/a.ts']);
    add('b', 'Redis', 'alpha', ['src/b.ts']);
    refreshTags(db);
    db.prepare('UPDATE tags SET hidden = 1, renamed = 1').run();
    deleteSession(db, 'claude-code', 'a');
    markSummaryToFollow(db, rowId('b'), NOW);
    expect(db.prepare('SELECT label FROM tags').all()).toEqual([{ label: 'Redis' }]);
    expect(refreshTags(db)).toBe(0);
  });
});

describe('the owner’s changes', () => {
  beforeEach(() => {
    add('a', 'Redis and Postgres');
    add('b', 'MySQL');
    refreshTags(db);
  });

  it('a new name stays when sessions are tagged again', () => {
    expect(renameTag(db, tool('Redis'), '  The   cache ')).toBe(true);
    summarise('a', 'Redis again');
    refreshTags(db);
    expect(tagsOf('a')).toEqual(['The cache']);
    expect(renameTag(db, tool('The cache'), ' ')).toBe(false);
  });

  it('merged tags count as one, and separate again', () => {
    expect(mergeTags(db, tool('MySQL'), tool('Postgres'))).toBe(true);
    expect(listTags(db, ['tool'], 1, 10)[0]).toMatchObject({ label: 'Postgres', sessions: 2 });
    expect(mergeTags(db, tool('Postgres'), tool('MySQL'))).toBe(false);
    expect(mergeTags(db, tool('Postgres'), tool('Redis'))).toBe(true);
    expect(tagsOf('a')).toEqual(['Redis']);
    expect(tagsOf('b')).toEqual(['Redis']);
    expect(separateTag(db, tool('MySQL'))).toBe(true);
    expect(tagsOf('b')).toEqual(['MySQL']);
  });

  it('merges only the same kind of thing', () => {
    add('c', 'PR 4');
    refreshTags(db);
    const pr = (db.prepare("SELECT id FROM tags WHERE kind = 'pr'").get() as { id: number }).id;
    expect(mergeTags(db, pr, tool('Redis'))).toBe(false);
  });

  it('a removed tag is gone everywhere until it is brought back', () => {
    hideTag(db, tool('Redis'), true);
    summarise('a', 'Redis once more');
    refreshTags(db);
    expect(tagsOf('a')).toEqual([]);
    hideTag(db, tool('Redis'), false);
    expect(tagsOf('a')).toEqual(['Redis']);
  });

  it('a tool they add is found in the sessions already stored', () => {
    add('c', 'Upload through the tile box');
    refreshTags(db);
    expect(tagsOf('c')).toEqual([]);
    const id = addTool(db, 'Tilebox', 'tile box, ,', NOW);
    expect(refreshTags(db)).toBe(3);
    expect(tagsOf('c')).toEqual(['Tilebox']);
    expect(id).toBe(tool('Tilebox'));
    expect(addTool(db, ' ', 'x', NOW)).toBeNull();
    expect(addTool(db, '-', '', NOW)).toBeNull();
  });
});

describe('related sessions', () => {
  it('come by what is rare, not by one shared tool', () => {
    add('a', 'APP-6611 with Redis and Docker');
    add('ticket', 'APP-6611 again');
    add('two', 'Redis and Docker');
    add('one', 'Docker');
    refreshTags(db);
    const related = relatedSessions(db, rowId('a'), 10);
    expect(related.map((r) => r.session_id)).toEqual(['claude-code:two', 'claude-code:ticket']);
    expect(related[1]!.shared.map((t) => t.label)).toEqual(['APP-6611']);
  });

  it('leave out what a quarter of everything has', () => {
    for (let i = 0; i < 10; i++) add(`s${i}`, i < 5 ? 'Redis and Docker' : 'Nothing');
    refreshTags(db);
    expect(relatedSessions(db, rowId('s0'), 10)).toEqual([]);
  });
});

describe('a project’s tags', () => {
  it('need two sessions for a tool, and relate the projects that share one', () => {
    for (const p of ['alpha', 'beta']) for (const n of [1, 2]) add(`${p}${n}`, 'Redis', p);
    add('g1', 'Redis', 'gamma');
    add('alpha3', 'Docker');
    refreshTags(db);
    const { tags, related } = projectTags(db, key('alpha'), 5);
    expect(tags.map((t) => [t.label, t.sessions])).toEqual([['Redis', 2]]);
    expect(related.map((r) => [r.key, r.shared.map((t) => t.label)])).toEqual([[key('beta'), ['Redis']]]);
  });

  it('count an older name in, and never relate a project to it', () => {
    add('n', 'Redis', 'alpha');
    add('o', 'Redis', 'old');
    refreshTags(db);
    mergeProject(db, key('old'), key('alpha'), NOW);
    expect(projectTags(db, key('alpha'), 5)).toMatchObject({ tags: [{ label: 'Redis', sessions: 2 }], related: [] });
    expect(listTags(db, ['tool'], 1, 5)[0]).toMatchObject({ projects: 1, sessions: 2 });
  });
});

describe('the tag pages', () => {
  let url: string;
  let close: () => Promise<void>;
  let cookie: string;
  async function start(explore = true): Promise<void> {
    const web: WebConfig = { imageTag: null, startedAt: NOW, digestsOn: false, backupStatusPath: null, secureCookies: false, publicOrigin: null, dailyBudgetUsd: null, landing: false, explore };
    const s = await startServer({ db, now: () => new Date(NOW), web });
    url = s.url;
    close = s.close;
    const { code } = createConnectCode(db, NOW);
    const login = await fetch(`${url}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }) });
    cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  }
  const get = (path: string, signedIn = true): Promise<Response> => fetch(url + path, { redirect: 'manual', headers: signedIn ? { Cookie: cookie } : {} });
  async function page(path: string): Promise<string> {
    const res = await get(path);
    expect(res.status).toBe(200);
    return res.text();
  }
  const csrf = async (): Promise<string> => /name="csrf" value="([^"]+)"/.exec(await page('/tags'))![1]!;
  const post = (action: string, form: Record<string, string>): Promise<Response> =>
    fetch(`${url}/tags/${action}`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });

  beforeEach(async () => {
    add('a', 'Redis and <Docker>', 'alpha', ['src/shared.ts', 'src/only-a.ts']);
    add('b', 'Redis with Docker', 'beta');
    add('c', 'Look again', 'alpha', ['src/shared.ts']);
    await start();
  });
  afterEach(async () => {
    await close();
  });

  it('list tools, and other things only when two sessions share them', async () => {
    const html = await page('/tags');
    for (const s of ['>Redis</a>', '>Docker</a>', '>src/shared.ts</a>']) expect(html).toContain(s);
    expect(html).not.toContain('only-a.ts');
    expect(await page('/projects')).toContain('<a href="/tags">Tags</a>');
  });

  it('one tag shows its projects and sessions, and search stays within it', async () => {
    const id = tool2('Redis', await page('/tags'));
    const html = await page(`/tags/${id}`);
    expect(html).toContain('2 sessions in 2 projects');
    expect(html.match(/class="hit"/g)).toHaveLength(2);
    const inBeta = await page(`/search?tag=${id}&project=${encodeURIComponent(key('beta'))}`);
    expect(inBeta.match(/class="hit"/g)).toHaveLength(1);
    expect(inBeta).toContain(`<input type="hidden" name="tag" value="${id}">`);
    expect((await page(`/search?tag=${id}&q=look`)).match(/class="hit"/g)).toBeNull();
    expect(await page('/search?tag=999')).not.toContain('With the tag');
  });

  it('sessions and projects show their tags and what is related', async () => {
    const session = await page('/sessions/claude-code%3Aa');
    expect(session).toContain('Related sessions (2)');
    expect(session).toContain('Both have ');
    expect(session).toContain('src/shared.ts</a>');
    expect(session).not.toContain('only-a.ts</a>');
    add('a2', 'Redis');
    add('b2', 'Redis', 'beta');
    expect(await page(`/projects/${encodeURIComponent(key('alpha'))}`)).toContain('Related projects');
  });

  it('take the owner’s changes, and lead a merged tag to the one it is shown as', async () => {
    const list = await page('/tags');
    const [redis, docker] = [tool2('Redis', list), tool2('Docker', list)];
    const token = await csrf();
    const renamed = await post('rename', { csrf: token, id: redis, label: 'Cache <b>' });
    expect([renamed.status, renamed.headers.get('location')]).toEqual([302, `/tags/${redis}`]);
    expect(await page('/tags')).toContain('>Cache &lt;b&gt;</a>');
    expect((await post('merge', { csrf: token, id: docker, into: redis })).headers.get('location')).toBe(`/tags/${docker}`);
    expect((await get(`/tags/${docker}`)).headers.get('location')).toBe(`/tags/${redis}`);
    await post('separate', { csrf: token, id: docker });
    expect((await get(`/tags/${docker}`)).status).toBe(200);
    expect((await post('hide', { csrf: token, id: docker })).headers.get('location')).toBe('/tags');
    expect((await get(`/tags/${docker}`)).status).toBe(404);
    expect(await page('/tags')).toContain('Removed tags');
    await post('show', { csrf: token, id: docker });
    expect((await get(`/tags/${docker}`)).status).toBe(200);
    const added = await post('add', { csrf: token, name: 'Lookout', words: 'look' });
    expect(await page(added.headers.get('location')!)).toContain('1 session in 1 project');
  });

  it('refuse what they cannot do', async () => {
    const token = await csrf();
    expect((await post('hide', { id: '1' })).status).toBe(403);
    expect((await post('hide', { csrf: token, id: '999' })).status).toBe(404);
    expect((await post('hide', { csrf: token, id: '1 OR 1' })).status).toBe(404);
    expect((await post('merge', { csrf: token, id: '1', into: '999' })).status).toBe(404);
    expect((await post('add', { csrf: token, name: '' })).status).toBe(400);
    expect((await post('nope', { csrf: token, id: '1' })).status).toBe(404);
    for (const path of ['/tags/', '/tags/x', '/tags/999', '/tags/1/2']) expect((await get(path)).status).toBe(404);
    for (const path of ['/tags', '/tags/1']) expect((await get(path, false)).headers.get('location')).toBe('/login');
  });

  it('do not exist with EXPLORE off, and nothing is tagged', async () => {
    await close();
    await start(false);
    expect((await get('/tags')).status).toBe(404);
    expect((await post('add', { name: 'x y' })).status).toBe(404);
    expect(await page('/projects')).not.toContain('/tags');
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_tagged').get()).toEqual({ n: 0 });
  });
});

const tool2 = (label: string, html: string): string => new RegExp(`href="/tags/(\\d+)">${label}</a>`).exec(html)![1]!;
