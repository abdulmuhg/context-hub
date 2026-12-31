import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countActivity } from '../src/activity.js';
import { openDb, type Db } from '../src/db.js';
import { saveDigest } from '../src/digest-store.js';
import { saveNote } from '../src/notes.js';
import { createConnectCode } from '../src/oauth/store.js';
import { upsertSession } from '../src/store.js';
import type { WebConfig } from '../src/web/routes.js';
import { makeSession, startServer, text, tool } from './helpers.js';

const NOW = new Date('2026-10-11T12:00:00.000Z');
const ALPHA = 'github.com/me/alpha';
const BOX = 'placeholder="Search sessions, notes and documents"';

let db: Db;
let url: string;
let close: () => Promise<void>;
let cookie: string;

async function start(explore: boolean): Promise<void> {
  const web: WebConfig = { imageTag: null, startedAt: NOW.toISOString(), digestsOn: false, backupStatusPath: null, secureCookies: false, publicOrigin: null, dailyBudgetUsd: null, landing: false, explore };
  const s = await startServer({ db, now: () => NOW, web });
  url = s.url;
  close = s.close;
  const { code } = createConnectCode(db, NOW.toISOString());
  const login = await fetch(`${url}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }) });
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
}

const get = (path: string, signedIn = true): Promise<Response> => fetch(url + path, { redirect: 'manual', headers: signedIn ? { Cookie: cookie } : {} });
async function page(path: string): Promise<string> {
  const res = await get(path);
  expect(res.status).toBe(200);
  return res.text();
}
const open = (id: string, query = ''): Promise<string> => page(`/sessions/${encodeURIComponent(id)}${query}`);

function add(over: Parameters<typeof makeSession>[0]): void {
  upsertSession(db, makeSession(over), NOW.toISOString());
}
function digest(id: string, over: Partial<Parameters<typeof saveDigest>[1]['body']>): void {
  const row = db.prepare('SELECT id, content_hash FROM sessions WHERE source_session_id = ?').get(id) as { id: number; content_hash: string };
  const body = { goal: 'g', done: [], decisions: [], open_items: [], key_refs: [], ...over };
  saveDigest(db, { sessionRowId: row.id, hash: row.content_hash, model: 'm', body, text: `Goal: ${body.goal}`, now: NOW.toISOString() });
}

beforeEach(() => {
  db = openDb(':memory:');
});
afterEach(async () => {
  await close();
});

describe('with EXPLORE off', () => {
  it('has no search box, no search page and no session page, and project pages list titles as text', async () => {
    add({});
    await start(false);
    for (const path of ['/', '/projects', '/activity', '/computers', '/sign-ins']) expect(await page(path)).not.toContain(BOX);
    expect((await get('/search?q=login')).status).toBe(404);
    expect((await get('/sessions/claude-code%3As1')).status).toBe(404);
    const project = await page(`/projects/${encodeURIComponent(ALPHA)}`);
    expect(project).not.toContain('/sessions/');
    expect(project).not.toContain('Where it stands now');
  });
});

describe('with EXPLORE on', () => {
  beforeEach(() => start(true));

  it('has one search box on every page', async () => {
    add({});
    for (const path of ['/', '/projects', '/activity', '/computers', '/sign-ins', '/search', `/projects/${encodeURIComponent(ALPHA)}`, '/sessions/claude-code%3As1']) {
      expect((await page(path)).split(BOX)).toHaveLength(2);
    }
  });

  it('sends a signed-out visitor to sign in and says nothing about what is stored', async () => {
    add({});
    for (const path of ['/search?q=login', '/sessions/claude-code%3As1', '/sessions/nothing']) {
      const res = await get(path, false);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/login');
      expect(await res.text()).toBe('');
    }
  });

  it('finds a session and links to the message that matched', async () => {
    add({});
    const html = await page('/search?q=cookie');
    expect(html).toContain('Fix the login bug');
    expect(html).toContain('<mark>cookie</mark>');
    expect(html).toContain('href="/sessions/claude-code%3As1?at=1#m1"');
    expect(html).toContain(`href="/projects/${encodeURIComponent(ALPHA)}"`);
  });

  it('separates the results that hold only some of the words', async () => {
    add({});
    expect(await page('/search?q=login+walrus')).toContain('Nothing has every word. These have some of the words');
    expect(await page('/search?q=walrus')).toContain('Nothing found.');
  });

  it('keeps the filters while paging and drops a project nothing is stored under', async () => {
    for (let i = 0; i < 25; i++) add({ source_session_id: `s${i}` });
    const html = await page(`/search?q=login&project=${encodeURIComponent(ALPHA)}&type=session&days=30`);
    expect(html.match(/class="hit"/g)).toHaveLength(20);
    expect(html).toContain(`href="/search?q=login&amp;project=${encodeURIComponent(ALPHA)}&amp;type=session&amp;days=30&amp;page=2"`);
    const two = await page(`/search?q=login&project=${encodeURIComponent(ALPHA)}&page=2`);
    expect(two.match(/class="hit"/g)).toHaveLength(5);
    expect((await page('/search?q=login&project=nope&type=x&days=3&page=zz')).match(/class="hit"/g)).toHaveLength(20);
  });

  it('names a session by its goal when its title is only markup', async () => {
    add({ title: '# Context from my IDE setup:' });
    digest('s1', { goal: 'Find out why sign-in loops' });
    expect(await page('/search')).toContain('>Find out why sign-in loops</a>');
    expect(await open('claude-code:s1')).toContain('<h1>Find out why sign-in loops</h1>');
  });

  it('escapes what was typed and what is stored', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    add({ title: evil, messages: [text(0, 'user', evil), text(1, 'assistant', evil), tool(2, evil, evil, evil)] });
    digest('s1', { goal: evil, done: [{ text: evil, seq: 0 }], decisions: [{ what: evil, why: evil, seq: null }], open_items: [{ text: evil, seq: null }], key_refs: [evil, 'https://e.test/"><img src=x>', 'javascript:alert(1)'] });
    for (const html of [await page(`/search?q=${encodeURIComponent(`"><img src=x> img`)}`), await page('/search?q=onerror'), await open('claude-code:s1')]) {
      expect(html).not.toContain('<img');
      expect(html).not.toContain('href="javascript:');
    }
  });

  it('shows decisions with their reason, open items and the conversation', async () => {
    add({ messages: [text(0, 'user', 'line one\n  line two'), text(1, 'assistant', '**Found** it'), tool(2, 'Bash', 'pnpm test', 'exit 1')] });
    digest('s1', { goal: 'Fix it', decisions: [{ what: 'Drop the cache', why: 'it was stale', seq: 1 }], open_items: [{ text: 'Write a test', seq: null }], key_refs: ['https://example.com/pr/1'] });
    const html = await open('claude-code:s1');
    expect(html).toContain('Drop the cache<span class="why">Because it was stale</span> <a class="cite" href="/sessions/claude-code%3As1?at=1#m1">');
    expect(html).toContain('Write a test');
    expect(html).toContain('<a href="https://example.com/pr/1" rel="noopener noreferrer">');
    expect(html).toContain('<div class="plain">line one\n  line two</div>');
    expect(html).toContain('<strong>Found</strong> it');
    expect(html).toContain('<b>Bash</b>');
    expect(html).toContain('Messages 1 to 3 of 3');
  });

  it('opens a long session near the asked message and pages both ways without a gap', async () => {
    add({ messages: Array.from({ length: 100 }, (_, i) => text(i, i % 2 === 0 ? 'user' : 'assistant', `message ${i} ${'x'.repeat(1500)}`)) });
    const shown = (html: string): number[] => [...html.matchAll(/id="m(\d+)"/g)].map((m) => Number(m[1]));
    const html = await open('claude-code:s1', '?at=50');
    const seqs = shown(html);
    expect(seqs[0]).toBe(47);
    const later = /href="(\/sessions\/[^"]+)">Later messages/.exec(html)![1]!;
    expect(shown(await page(later))[0]).toBe(seqs[seqs.length - 1]! + 1);
    const earlier = /href="(\/sessions\/[^"]+)">Earlier messages/.exec(html)![1]!;
    expect(shown(await page(earlier))[0]).toBe(7);
    expect(shown(await open('claude-code:s1', '?at=abc'))[0]).toBe(0);
  });

  it('reads a document and a note as one text, not as a conversation', async () => {
    add({ source: 'doc', source_session_id: `${ALPHA}#notes/plan.md`, title: 'Plan', messages: [text(0, 'user', '# Plan\n\n| A |\n|---|\n| b |')] });
    const doc = await open(`doc:${ALPHA}#notes/plan.md`);
    expect(doc).toContain('<td>b</td>');
    expect(doc).toContain('notes/plan.md');
    expect(doc).not.toContain('Conversation');
    saveNote(db, { project: ALPHA, title: 'Release note', text: 'Shipped **it**' }, NOW.toISOString());
    const { source_session_id } = db.prepare("SELECT source_session_id FROM sessions WHERE source = 'note'").get() as { source_session_id: string };
    expect(await open(`note:${source_session_id}`)).toContain('<strong>it</strong>');
  });

  it('a long document opened at a match leads back to its start', async () => {
    add({ source: 'doc', source_session_id: `${ALPHA}#long.md`, title: 'Long', messages: Array.from({ length: 9 }, (_, i) => text(i, 'user', i === 8 ? 'the walrus part' : 'filler')) });
    const href = /href="(\/sessions\/[^"]+)"/.exec(await page('/search?q=walrus'))![1]!;
    const html = await page(href);
    expect(html).toContain('the walrus part');
    expect(html).toContain(`href="/sessions/${encodeURIComponent(`doc:${ALPHA}#long.md`)}">From the start</a>`);
  });

  it('answers 404 for an id nothing is stored under, however it is written', async () => {
    for (const path of ['/sessions/', '/sessions/nope', '/sessions/claude-code%3Anope', '/sessions/a/b', '/sessions/%zz']) {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain('No such session');
    }
  });

  it('project pages open their sessions and documents and lead to the rest', async () => {
    add({});
    add({ source: 'doc', source_session_id: `${ALPHA}#a.md`, title: 'Doc' });
    const html = await page(`/projects/${encodeURIComponent(ALPHA)}`);
    expect(html).toContain('href="/sessions/claude-code%3As1"');
    expect(html).toContain(`href="/sessions/${encodeURIComponent(`doc:${ALPHA}#a.md`)}"`);
    const all = /href="([^"]+)">Search these documents/.exec(html)![1]!.replace('&amp;', '&');
    expect((await page(all)).match(/class="hit"/g)).toHaveLength(1);
  });

  it("does not put the owner's own searching and reading in the activity log", async () => {
    add({});
    const before = countActivity(db, {});
    await page('/search?q=login');
    await open('claude-code:s1');
    expect(countActivity(db, {})).toBe(before);
  });
});
