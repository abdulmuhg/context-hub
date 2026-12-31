import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { saveProjectState } from '../src/digest-store.js';
import { createConnectCode } from '../src/oauth/store.js';
import { mergeProject } from '../src/project-merges.js';
import { upsertSession } from '../src/store.js';
import type { WebConfig } from '../src/web/routes.js';
import { makeSession, startServer } from './helpers.js';

const NOW = '2026-10-11T12:00:00.000Z';
const key = (name: string): string => `github.com/me/${name}`;

let db: Db;
let url: string;
let close: () => Promise<void>;
let cookie: string;

/** A project last active on that day of October, with a briefing that lists `open`. */
function project(name: string, day: number, open: string[] | null): void {
  upsertSession(db, makeSession({ source_session_id: name, project_key: key(name), title: `Work on ${name}`, last_activity_at: `2026-10-${String(day).padStart(2, '0')}T10:00:00.000Z` }), NOW);
  if (open === null) return;
  const { id } = db.prepare('SELECT id FROM projects WHERE key = ?').get(key(name)) as { id: number };
  const body = `## Current state\n- Fine\n\n## Open items\n${open.map((o) => `- ${o}`).join('\n')}\n\n## Latest sessions\n- none`;
  saveProjectState(db, id, { summary: `${name} is on its way.`, body, model: 'm' }, NOW, true);
}

async function start(explore = true, landing = false): Promise<void> {
  const web: WebConfig = { imageTag: null, startedAt: NOW, digestsOn: false, backupStatusPath: null, secureCookies: false, publicOrigin: null, dailyBudgetUsd: null, landing, explore };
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
const order = (html: string, ...parts: string[]): void => {
  const at = parts.map((p) => html.indexOf(p));
  expect(at, parts.join(', ')).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};
const names = (html: string): string[] => [...html.matchAll(/class="hit-name" href="[^"]+">([^<]+)</g)].map((m) => m[1]!);

beforeEach(async () => {
  db = openDb(':memory:');
  project('alpha', 5, ['Ship <b>it</b>', 'Write **docs**', 'Third thing']);
  project('beta', 9, []);
  project('gamma', 2, ['Old thing']);
  project('scratch-1', 10, ['Never shown']);
  await start();
});
afterEach(async () => close());

describe('the home page', () => {
  it('has one search box, then projects by newest activity, then what their briefings leave open', async () => {
    const html = await page('/');
    expect(html.match(/<form[^>]*role="search"/g)).toHaveLength(1);
    order(html, 'role="search"', '<h2>Projects</h2>', '<h2>Loose ends</h2>');
    expect(names(html)).toEqual(['beta', 'alpha', 'gamma', 'alpha', 'gamma']);
    expect(html).toContain('Ship &lt;b&gt;it&lt;/b&gt;');
    expect(html).toContain('<strong>docs</strong>');
    expect(html).not.toContain('Third thing');
    expect(html).toContain('and 1 more');
    expect(html).not.toContain('Never shown');
  });

  it('shows an older name’s loose ends under its project', async () => {
    project('delta', 8, null);
    mergeProject(db, key('gamma'), key('delta'), NOW);
    expect(names(await page('/'))).toEqual(['beta', 'delta', 'alpha', 'delta', 'alpha']);
  });

  it('says when something is wrong, and leads to the page that has the rest', async () => {
    const html = await page('/');
    const count = /href="\/sync#notifications">(\d+) problems? with/.exec(html)?.[1];
    const sync = await page('/sync');
    expect(sync.includes('has-problems')).toBe(count !== undefined);
    for (const s of ['<h2>Activity</h2>', 'action="/sync"', 'href="/sync?direction=in"']) expect(sync).toContain(s);
    expect(html).not.toContain('<h2>Activity</h2>');
  });

  it('lists every loose end, the project untouched for longest first', async () => {
    const html = await page('/loose-ends');
    order(html, 'Old thing', 'Ship &lt;b&gt;', 'Third thing');
    expect(html).not.toContain('beta');
  });

  it('puts Home and Sync in the links of every page, and marks one', async () => {
    for (const [path, label] of [['/', 'Home'], ['/loose-ends', 'Home'], ['/projects', 'Projects'], ['/sync', 'Sync'], ['/activity', 'Sync'], ['/computers', 'Computers'], ['/sign-ins', 'Access'], ['/search', '']] as const) {
      const nav = /<nav class="nav"[\s\S]*?<\/nav>/.exec(await page(path))![0];
      expect([...nav.matchAll(/title="([^"]+)"/g)].map((m) => m[1]), path).toEqual(['Home', 'Projects', 'Sync', 'Computers', 'Access']);
      expect(/title="([^"]+)" aria-current="page"/.exec(nav)?.[1] ?? '', path).toBe(label);
    }
    const refused = await fetch(`${url}/sign-ins/code`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: /name="csrf" value="([^"]+)"/.exec(await page('/'))![1]!, purpose: 'nope' }) });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('title="Home"');
  });

  it('needs a session, and leaves the landing page to visitors', async () => {
    for (const path of ['/', '/sync', '/loose-ends']) expect((await get(path, false)).headers.get('location')).toBe('/login');
    await close();
    await start(true, true);
    expect(await (await get('/', false)).text()).not.toContain('Loose ends');
    expect(await page('/')).toContain('Loose ends');
  });

  it('is the Feed with EXPLORE off', async () => {
    await close();
    await start(false);
    const html = await page('/');
    expect(html).toContain('<title>Feed - context-hub</title>');
    expect(html).toContain('action="/"');
    expect(html).not.toMatch(/title="Home"|\/sync/);
    for (const path of ['/sync', '/loose-ends']) expect((await get(path)).status).toBe(404);
  });

  it('works for an empty hub', async () => {
    await close();
    db = openDb(':memory:');
    await start();
    const html = await page('/');
    expect(html).toContain('No projects yet.');
    expect(html).toContain('Nothing noted as open.');
    expect(await page('/loose-ends')).toContain('Nothing noted as open.');
  });
});
