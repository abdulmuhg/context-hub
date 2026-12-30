import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { saveDigest, saveProjectState } from '../src/digest-store.js';
import { createConnectCode } from '../src/oauth/store.js';
import { mergeProject } from '../src/project-merges.js';
import { upsertSession } from '../src/store.js';
import type { WebConfig } from '../src/web/routes.js';
import { makeSession, startServer } from './helpers.js';

const NOW = new Date('2026-10-11T12:00:00.000Z');
const ALPHA = 'github.com/me/alpha';
const OLD = 'github.com/me/alpha-app';
const BODY = [
  '## What this is',
  'A map for walkers.',
  '## Current state',
  '- Offline maps **work**',
  '## Recent decisions',
  '- Tiles are capped at 300 MB',
  '## Open items',
  '- Test on an old phone',
  '## Latest sessions',
  '- `claude-code:s1` listed by the briefing',
].join('\n');

let db: Db;
let url: string;
let close: () => Promise<void>;
let cookie: string;

async function start(explore = true): Promise<void> {
  const web: WebConfig = { imageTag: null, startedAt: NOW.toISOString(), digestsOn: false, backupStatusPath: null, secureCookies: false, publicOrigin: null, dailyBudgetUsd: null, landing: false, explore };
  const s = await startServer({ db, now: () => NOW, web });
  url = s.url;
  close = s.close;
  const { code } = createConnectCode(db, NOW.toISOString());
  const login = await fetch(`${url}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }) });
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
}
const address = (key: string): string => `/projects/${encodeURIComponent(key)}`;
const get = (path: string): Promise<Response> => fetch(url + path, { redirect: 'manual', headers: { Cookie: cookie } });
async function page(path: string): Promise<string> {
  const res = await get(path);
  expect(res.status).toBe(200);
  return res.text();
}
const csrfOf = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const post = (path: string, form: Record<string, string>): Promise<Response> =>
  fetch(url + path, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });

const add = (over: Parameters<typeof makeSession>[0] = {}): void => void upsertSession(db, makeSession(over), NOW.toISOString());
function digest(id: string, over: Partial<Parameters<typeof saveDigest>[1]['body']>): void {
  const row = db.prepare('SELECT id, content_hash FROM sessions WHERE source_session_id = ?').get(id) as { id: number; content_hash: string };
  const body = { goal: 'g', done: [], decisions: [], open_items: [], key_refs: [], ...over };
  saveDigest(db, { sessionRowId: row.id, hash: row.content_hash, model: 'm', body, text: `Goal: ${body.goal}`, now: NOW.toISOString() });
}
function brief(key: string, summary: string, body = BODY): void {
  const { id } = db.prepare('SELECT id FROM projects WHERE key = ?').get(key) as { id: number };
  saveProjectState(db, id, { summary, body, model: 'm' }, NOW.toISOString(), true);
}
const inOrder = (html: string, parts: string[]): void => {
  const at = parts.map((p) => html.indexOf(p));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};

beforeEach(async () => {
  db = openDb(':memory:');
  await start();
});
afterEach(async () => {
  await close();
});

describe('a project page', () => {
  it('opens with where it stands, then what is open, then decisions, sessions, documents and the rest', async () => {
    add();
    add({ source: 'doc', source_session_id: `${ALPHA}#a.md`, title: 'Doc' });
    brief(ALPHA, 'Ready for a first release.');
    const html = await page(address(ALPHA));
    inOrder(html, [
      '<h2>Where it stands now</h2>',
      'Ready for a first release.',
      'Offline maps <strong>work</strong>',
      '<h2>What&#39;s open</h2>',
      'Test on an old phone',
      '<h2>Past decisions</h2>',
      'Tiles are capped at 300 MB',
      '<h2>Recent sessions and notes</h2>',
      'Fix the login bug',
      '<h2>Documents</h2>',
      '<h2>About</h2>',
      'A map for walkers.',
    ]);
    expect(html).not.toContain('listed by the briefing');
  });

  it('keeps a section it has no place for', async () => {
    add();
    brief(ALPHA, 's', 'Before any heading.\n## Git\n- 2 pull requests open\n## Open Items\n- one');
    const html = await page(address(ALPHA));
    inOrder(html, ['What&#39;s open', '<li>one</li>', '<h2>About</h2>', 'Before any heading.', '2 pull requests open']);
  });

  it('without a briefing, shows the open items and decisions of the sessions', async () => {
    add();
    digest('s1', { goal: 'Fix it', decisions: [{ what: 'Use <cookies>', why: 'simpler', seq: 1 }], open_items: [{ text: 'Write a test', seq: 0 }] });
    const html = await page(address(ALPHA));
    inOrder(html, ['No briefing yet', 'Some may be done since', 'Write a test', 'Use &lt;cookies&gt;', 'Because simpler']);
    expect(html).toContain('href="/sessions/claude-code%3As1?at=1#m1"');
    expect(html).toContain('<details class="fold" open><summary>The decision, with');
  });

  it('lists every decision on its own pages, newest first', async () => {
    const many = (n: number, from: string) => Array.from({ length: n }, (_, i) => ({ what: `${from}-${i}.`, why: 'w', seq: 0 }));
    add({ source_session_id: 'a', last_activity_at: '2026-10-01T00:00:00.000Z' });
    add({ source_session_id: 'b', last_activity_at: '2026-10-02T00:00:00.000Z' });
    digest('a', { decisions: many(40, 'early') });
    digest('b', { decisions: many(20, 'late') });
    const home = await page(address(ALPHA));
    expect(home).toContain(`href="${address(ALPHA)}?decisions=1">See all 60</a>`);
    expect(home).not.toContain('early-0.');
    const first = await page(`${address(ALPHA)}?decisions=1`);
    inOrder(first, ['60 decisions', 'late-0.', 'late-19.', 'early-0.', 'early-29.', 'decisions=2">Older']);
    expect(first).not.toContain('early-30.');
    const second = await page(`${address(ALPHA)}?decisions=2`);
    inOrder(second, ['early-30.', 'early-39.', 'decisions=1">Newer']);
    expect(second).not.toContain('Older</a>');
    expect(await page(`${address(ALPHA)}?decisions=x`)).toContain('Where it stands now');
  });

  it('answers 404 for a project that does not exist', async () => {
    for (const path of ['/projects/', '/projects/a/b', '/projects/%zz']) expect((await get(path)).status).toBe(404);
  });
});

describe('older names', () => {
  beforeEach(() => {
    add();
    add({ source_session_id: 'o', project_key: OLD, title: 'From the old name' });
  });

  it('shows both under one page after the form is sent, and each again after Separate', async () => {
    brief(ALPHA, 'New summary.');
    brief(OLD, 'Old summary.');
    const before = await page(address(ALPHA));
    expect(before).not.toContain('From the old name');
    const csrf = csrfOf(before);
    const merged = await post('/projects/merge', { csrf, into: ALPHA, key: OLD });
    expect([merged.status, merged.headers.get('location')]).toEqual([302, address(ALPHA)]);

    const after = await page(address(ALPHA));
    expect(after).toContain('From the old name');
    expect(after).toContain('New summary.');
    expect(after).not.toContain('Old summary.');
    const old = await get(address(OLD));
    expect([old.status, old.headers.get('location')]).toEqual([302, address(ALPHA)]);

    const back = await post('/projects/separate', { csrf, key: OLD });
    expect([back.status, back.headers.get('location')]).toEqual([302, address(OLD)]);
    expect(await page(address(ALPHA))).not.toContain('From the old name');
  });

  it('refuses a form without the anti-forgery value, and a project that does not exist', async () => {
    const csrf = csrfOf(await page(address(ALPHA)));
    expect((await post('/projects/merge', { into: ALPHA, key: OLD })).status).toBe(403);
    expect((await post('/projects/separate', { key: OLD })).status).toBe(403);
    expect((await post('/projects/merge', { csrf, into: ALPHA, key: 'nope' })).status).toBe(404);
    expect((await post('/projects/merge', { csrf, into: 'nope', key: OLD })).status).toBe(404);
    expect((await post('/projects/separate', { csrf, key: OLD })).status).toBe(404);
    expect((await post('/projects/merge', { csrf, into: ALPHA, key: '' })).headers.get('location')).toBe(address(ALPHA));
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_merges').get()).toEqual({ n: 0 });
  });

  it('search in the project covers both, asked for by either name', async () => {
    mergeProject(db, OLD, ALPHA, NOW.toISOString());
    for (const key of [ALPHA, OLD]) {
      const html = await page(`/search?project=${encodeURIComponent(key)}`);
      expect(html.match(/class="hit"/g)).toHaveLength(2);
      expect(html).toContain(`<option value="${ALPHA}" selected>`);
      expect(html).not.toContain(`<option value="${OLD}"`);
    }
  });

  it('does not exist with EXPLORE off', async () => {
    mergeProject(db, OLD, ALPHA, NOW.toISOString());
    await close();
    await start(false);
    expect((await post('/projects/merge', { csrf: csrfOf(await page('/projects')), into: ALPHA, key: OLD })).status).toBe(404);
    expect((await get(address(OLD))).status).toBe(200);
  });
});

describe('the project list', () => {
  it('counts an older name in, finds it by either name, and folds scratch folders away', async () => {
    add();
    add({ source_session_id: 'o', project_key: OLD });
    add({ source_session_id: 't', project_key: 'local:scratch-2026-10-01-a1b2c3' });
    mergeProject(db, OLD, ALPHA, NOW.toISOString());
    const html = await page('/projects');
    expect(html.match(/<tr data-filter-text/g)).toHaveLength(2);
    expect(html).toContain(`data-filter-text="alpha ${ALPHA} ${OLD} "`);
    inOrder(html, ['>alpha</a>', 'data-label="Sessions">2<', '<summary>1 scratch folder</summary>', 'scratch-2026-10-01-a1b2c3</a>']);
  });
});
