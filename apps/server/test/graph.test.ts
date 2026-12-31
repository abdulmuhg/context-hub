import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { saveDigest } from '../src/digest-store.js';
import { fullGraph, graphAround, setWorkProjects, workProjects } from '../src/graph.js';
import { LABEL_HEIGHT, layout } from '../src/graph-layout.js';
import { createConnectCode } from '../src/oauth/store.js';
import { mergeProject } from '../src/project-merges.js';
import { upsertSession } from '../src/store.js';
import { refreshTags } from '../src/tags.js';
import type { WebConfig } from '../src/web/routes.js';
import { makeSession, startServer } from './helpers.js';

const NOW = '2026-10-11T12:00:00.000Z';
const key = (name: string): string => `github.com/me/${name}`;

let db: Db;
/** Two sessions in a project, which is what makes a tool count for it. */
function uses(project: string, tools: string, decision = '', synced = NOW, active = '2026-10-01T11:00:00.000Z'): void {
  for (const n of [1, 2]) {
    const id = `${project}-${n}`;
    const session = makeSession({ source_session_id: id, project_key: key(project), title: `Session ${id}`, last_activity_at: active });
    upsertSession(db, session, synced);
    const { id: sessionRowId } = db.prepare('SELECT id FROM sessions WHERE source_session_id = ?').get(id) as { id: number };
    const decisions = decision === '' || n === 2 ? [] : [{ what: decision, why: 'it is simpler', seq: 0 }];
    const body = { goal: tools, done: [], decisions, open_items: [], key_refs: [] };
    saveDigest(db, { sessionRowId, hash: session.content_hash, model: 'm', body, text: `Goal: ${tools}`, now: NOW });
  }
}
const drawn = (g: { projects: { name: string }[]; tags: { tag: { label: string }; projects: string[] }[] } | null) =>
  g && { projects: g.projects.map((p) => p.name).sort(), tags: g.tags.map((t) => `${t.tag.label} ${t.projects.length}`) };

beforeEach(() => {
  db = openDb(':memory:');
});

describe('fullGraph', () => {
  it('draws the projects that share a tag, and names the others apart', () => {
    uses('alpha', 'Redis and Docker');
    uses('beta', 'Redis');
    uses('gamma', 'Docker');
    uses('delta', 'Kotlin');
    refreshTags(db);
    const g = fullGraph(db, false);
    expect(drawn(g)).toEqual({ projects: ['alpha', 'beta', 'gamma'], tags: ['Docker 2', 'Redis 2'] });
    expect(g.alone.map((p) => p.name)).toEqual(['delta']);
  });

  it('gives a tag on more than a quarter of the projects no dot', () => {
    for (let i = 0; i < 8; i++) uses(`p${i}`, i < 2 ? 'Docker and Redis' : 'Redis');
    refreshTags(db);
    expect(drawn(fullGraph(db, false))).toEqual({ projects: ['p0', 'p1'], tags: ['Docker 2'] });
  });

  it('never draws a scratch folder, and draws an older name as its project', () => {
    uses('alpha', 'Redis');
    uses('scratch-1', 'Redis');
    uses('old', 'Redis');
    refreshTags(db);
    expect(drawn(fullGraph(db, false))).toMatchObject({ projects: ['alpha', 'old'] });
    mergeProject(db, key('old'), key('alpha'), NOW);
    expect(fullGraph(db, false).tags).toEqual([]);
  });

  it('leaves work out when asked, with the tags only work shares', () => {
    uses('alpha', 'Redis');
    uses('beta', 'Redis');
    uses('till', 'Redis and Kotlin');
    uses('till-old', 'Kotlin');
    refreshTags(db);
    setWorkProjects(db, [key('till-old'), key('no such project')]);
    mergeProject(db, key('till-old'), key('till'), NOW);
    expect([...workProjects(db)]).toEqual([key('till')]);
    expect(drawn(fullGraph(db, true))).toEqual({ projects: ['alpha', 'beta'], tags: ['Redis 2'] });
    setWorkProjects(db, []);
    expect(fullGraph(db, true).projects).toHaveLength(3);
  });
});

describe('graphAround', () => {
  beforeEach(() => {
    uses('alpha', 'Redis and Docker');
    uses('beta', 'Redis');
    uses('gamma', 'Docker');
    uses('delta', 'Kotlin');
    refreshTags(db);
  });

  it('shows who shares one project’s tags', () => {
    expect(drawn(graphAround(db, [key('beta')], 5, 5))).toEqual({ projects: ['alpha', 'beta'], tags: ['Redis 2'] });
    expect(drawn(graphAround(db, [key('alpha')], 1, 5))).toEqual({ projects: ['alpha', 'gamma'], tags: ['Docker 2'] });
    expect(graphAround(db, [key('delta')], 5, 5)).toBeNull();
  });

  it('shows what links several projects to each other, and no one else', () => {
    expect(drawn(graphAround(db, [key('alpha'), key('beta'), key('delta')], 5, 5))).toEqual({ projects: ['alpha', 'beta'], tags: ['Redis 2'] });
    expect(graphAround(db, [key('beta'), key('gamma')], 5, 5)).toBeNull();
    expect(graphAround(db, [], 5, 5)).toBeNull();
  });
});

describe('layout', () => {
  it('covers no dot or name with another, and draws the same graph the same way', () => {
    const nodes = Array.from({ length: 90 }, (_, i) => ({ r: 4 + (i % 9), label: 30 + ((i * 37) % 120) }));
    const links = Array.from({ length: 150 }, (_, i): [number, number] => [i % 40, 40 + ((i * 7) % 50)]);
    const { at, box } = layout(nodes, links);
    expect(layout(nodes, links).at).toEqual(at);
    for (let a = 0; a < nodes.length; a++) {
      const [p, n] = [at[a]!, nodes[a]!];
      expect(p.x - n.label / 2 >= box.x && p.x + n.label / 2 <= box.x + box.w && p.y - n.r >= box.y && p.y + n.r + LABEL_HEIGHT <= box.y + box.h).toBe(true);
      for (let b = a + 1; b < nodes.length; b++) {
        const [q, m] = [at[b]!, nodes[b]!];
        const apartX = Math.abs(p.x - q.x) >= (Math.max(2 * n.r, n.label) + Math.max(2 * m.r, m.label)) / 2;
        const apartY = p.y < q.y ? q.y - m.r >= p.y + n.r + LABEL_HEIGHT : p.y - n.r >= q.y + m.r + LABEL_HEIGHT;
        expect(apartX || apartY, `${a} and ${b}`).toBe(true);
      }
    }
  });

  it('takes nothing, and one dot', () => {
    expect(layout([], []).at).toEqual([]);
    expect(layout([{ r: 5, label: 20 }], []).box.w).toBeGreaterThan(20);
  });
});

describe('the graph page', () => {
  let url: string;
  let close: () => Promise<void>;
  let cookie: string;
  async function start(explore = true, homeGraph = false): Promise<void> {
    const web: WebConfig = { imageTag: null, startedAt: NOW, digestsOn: false, backupStatusPath: null, secureCookies: false, publicOrigin: null, dailyBudgetUsd: null, landing: false, explore, homeGraph };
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
  const mark = (form: [string, string][]): Promise<Response> =>
    fetch(`${url}/graph/work`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  const token = async (): Promise<string> => /name="csrf" value="([^"]+)"/.exec(await page('/graph'))![1]!;

  beforeEach(async () => {
    uses('alpha', 'Redis', 'Keep <b>one</b> queue');
    uses('beta', 'Redis');
    uses('till', 'Redis', 'Ship the till on Friday');
    await start();
  });
  afterEach(async () => {
    await close();
  });

  it('draws each dot as a link, with a panel for the script to show', async () => {
    const html = await page('/graph');
    expect(html.match(/<a class="node project"/g)).toHaveLength(3);
    expect(html.match(/<a class="node topic"/g)).toHaveLength(1);
    expect(html.match(/<line /g)).toHaveLength(3);
    expect(html).toContain('Keep &lt;b&gt;one&lt;/b&gt; queue');
    expect(html).not.toContain(' style="');
    expect(await page('/projects')).toContain('<a href="/graph">Graph</a>');
  });

  it('hides work projects altogether, once they are marked', async () => {
    expect(await page('/graph')).not.toContain('?work=hide');
    const csrf = await token();
    const res = await mark([['csrf', csrf], ['key', key('till')]]);
    expect([res.status, res.headers.get('location')]).toEqual([302, '/graph']);
    expect(await page('/graph')).toContain('href="/graph?work=hide"');
    const hidden = await page('/graph?work=hide');
    expect(hidden).toContain('Work is hidden');
    expect(hidden).toContain('alpha');
    expect(hidden).not.toMatch(/till/i);
    await mark([['csrf', csrf]]);
    expect(workProjects(db).size).toBe(0);
  });

  it('sits beside search results and on a project’s page', async () => {
    const results = await page('/search?q=redis');
    expect(results).toContain('data-graph="small"');
    expect(results).toContain(`data-node="p:${key('alpha')}"`);
    const project = await page(`/projects/${encodeURIComponent(key('alpha'))}`);
    expect(project).toContain('node project focus');
    expect(project).toContain(`href="/graph#${encodeURIComponent(`p:${key('alpha')}`)}"`);
    expect(await page('/search?q=nothinglikeit')).not.toContain('data-graph');
  });

  it('needs a session and the form’s token, and does not exist with EXPLORE off', async () => {
    expect((await get('/graph', false)).headers.get('location')).toBe('/login');
    expect((await mark([['key', key('till')]])).status).toBe(403);
    await close();
    await start(false);
    expect((await get('/graph')).status).toBe(404);
    expect((await mark([['key', key('till')]])).status).toBe(404);
    expect(await page('/projects')).not.toContain('/graph');
    expect(workProjects(db).size).toBe(0);
  });

  it('says so when nothing is linked', async () => {
    await page('/graph');
    db.prepare('DELETE FROM session_tags').run();
    expect(await page('/graph')).toContain('No two projects share a tag yet.');
  });

  describe('on the home page', () => {
    const EARLIER = '2026-10-11T09:00:00.000Z';
    /** The dots drawn as belonging to the last sync, by name. */
    const lit = (html: string): string[] => [...html.matchAll(/<a class="node [^"]*\bon\b[^"]*"[\s\S]*?<text[^>]*>([^<]+)</g)].map((m) => m[1]!).sort();
    const lastSynced = (html: string): string | undefined => /Last synced: <a href="[^"]+">([^<]+)</.exec(html)?.[1];

    beforeEach(async () => {
      await close();
      db = openDb(':memory:');
      await start(true, true);
    });

    it('lights the last synced project and its tags, and leads to it on the full graph', async () => {
      uses('alpha', 'Redis and Docker', '', EARLIER);
      uses('beta', 'Redis');
      uses('gamma', 'Docker', '', EARLIER);
      const html = await page('/');
      expect(lastSynced(html)).toBe('beta');
      expect(lit(html)).toEqual(['Redis', 'beta']);
      expect(html.match(/<a class="node /g)).toHaveLength(5);
      expect(html.match(/<line class="on"/g)).toHaveLength(1);
      expect(html).toContain('beta: 2 sessions, last synced');
      expect(html).toContain(`href="/graph#${encodeURIComponent(`p:${key('beta')}`)}"`);
      expect(html.indexOf('data-graph="home"')).toBeLessThan(html.indexOf('<h2>Projects</h2>'));
      expect(html).not.toContain(' style="');
    });

    it('takes the project last worked on when one sync brought several', async () => {
      uses('alpha', 'Redis', '', '2026-10-11T11:58:00.000Z', '2026-10-10T08:00:00.000Z');
      uses('beta', 'Redis', '', NOW, '2026-10-02T08:00:00.000Z');
      uses('gamma', 'Redis', '', EARLIER, '2026-10-11T08:00:00.000Z');
      expect(lastSynced(await page('/'))).toBe('alpha');
    });

    it('takes no scratch folder or document for the last sync, and an older name as its project', async () => {
      uses('alpha', 'Redis', '', '2026-10-11T08:00:00.000Z');
      uses('beta', 'Redis', '', EARLIER);
      uses('scratch-1', 'Redis');
      upsertSession(db, makeSession({ source: 'doc', source_session_id: 'notes.md', project_key: key('alpha') }), NOW);
      expect(lastSynced(await page('/'))).toBe('beta');
      mergeProject(db, key('beta'), key('alpha'), NOW);
      expect(lastSynced(await page('/'))).toBe('alpha');
    });

    it('draws the rest when the last synced project links to nothing', async () => {
      uses('alpha', 'Redis', '', EARLIER);
      uses('beta', 'Redis', '', EARLIER);
      uses('delta', 'Kotlin');
      const html = await page('/');
      expect(lastSynced(html)).toBe('delta');
      expect(html).toContain('nothing is highlighted');
      expect(html.match(/<a class="node /g)).toHaveLength(3);
      expect(lit(html)).toEqual([]);
      expect(html).not.toContain('class="picking"');
    });

    it('says why there is no drawing yet', async () => {
      expect(await page('/')).toContain('show here after the first sync');
      uses('alpha', 'Redis');
      const html = await page('/');
      expect(html).toContain('No two projects share a tag yet.');
      expect(html).not.toContain('data-graph');
    });

    it('opens without the graph when it can’t be drawn', async () => {
      uses('alpha', 'Redis');
      db.exec('DROP VIEW shown_tags');
      const html = await page('/');
      expect(html).toContain('can&#39;t be drawn right now');
      expect(html).toContain(`href="/projects/${encodeURIComponent(key('alpha'))}"`);
    });

    it('stays a link in the Projects card with HOME_GRAPH off', async () => {
      uses('alpha', 'Redis');
      uses('beta', 'Redis');
      expect(await page('/')).not.toContain('<a href="/graph">Graph</a>');
      await close();
      await start();
      const html = await page('/');
      expect(html).toContain('<a href="/graph">Graph</a>');
      expect(html).not.toContain('data-graph');
    });
  });
});
