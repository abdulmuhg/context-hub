import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Trigger } from '@context-hub/core';
import { logActivity, type Action, type Direction } from '../src/activity.js';
import { openDb, type Db } from '../src/db.js';
import { markDigestPending, refuseDigest, saveDigest, saveProjectState } from '../src/digest-store.js';
import { createConnectCode } from '../src/oauth/store.js';
import { AuthLimiter } from '../src/ratelimit.js';
import type { WebConfig } from '../src/web/routes.js';
import { installLines } from '../src/client-dist.js';
import { escapeHtml } from '../src/web/html.js';
import { codePage } from '../src/web/pages.js';
import { startServer } from './helpers.js';

const START = new Date('2026-10-20T12:00:00.000Z');
const HOUR = 3_600_000;
const MINUTE = 60_000;
const ago = (ms: number) => new Date(START.getTime() - ms).toISOString();

const JSONROOM = 'github.com/abdulmuhg/jsonroom';

let db: Db;
let url: string;
let close: () => Promise<void>;
let clock: Date;
let cfg: WebConfig;
let cookie: string;

/** A main session (or, with source 'note', a saved note) straight into the tables. */
function addSession(
  id: string,
  project: string,
  over: { title?: string; source?: string; at?: string } = {},
): number {
  const at = over.at ?? ago(HOUR);
  db.prepare('INSERT INTO projects(key, name, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').run(
    project,
    project.split('/').pop(),
    at,
  );
  const projectId = (db.prepare('SELECT id FROM projects WHERE key = ?').get(project) as { id: number }).id;
  const info = db
    .prepare(
      `INSERT INTO sessions(source, source_session_id, project_id, parent, title, started_at, last_activity_at, content_hash, synced_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 'h1', ?)`,
    )
    .run(over.source ?? 'claude-code', id, projectId, over.title ?? `title ${id}`, at, at, at);
  return Number(info.lastInsertRowid);
}

const projectId = (key: string): number => (db.prepare('SELECT id FROM projects WHERE key = ?').get(key) as { id: number }).id;

const log = (
  at: string,
  over: Partial<{ direction: Direction; action: Action; projectKey: string | null; actor: string; detail: string | null; trigger: Trigger }> = {},
): void => {
  logActivity(
    db,
    {
      direction: over.direction ?? 'out',
      action: over.action ?? 'get_project',
      projectKey: over.projectKey === undefined ? 'local:alpha' : over.projectKey,
      sessionRef: null,
      actor: over.actor ?? 'claude.ai',
      detail: over.detail === undefined ? null : over.detail,
      trigger: over.trigger ?? null,
    },
    at,
  );
};

beforeEach(async () => {
  db = openDb(':memory:');
  clock = START;
  cfg = {
    imageTag: 'deadbee',
    startedAt: ago(HOUR),
    digestsOn: true,
    backupStatusPath: null,
    secureCookies: false,
    publicOrigin: null,
    dailyBudgetUsd: null,
    landing: false,
  };
  const s = await startServer({ db, now: () => clock, limiter: new AuthLimiter(() => clock.getTime()), web: cfg });
  url = s.url;
  close = s.close;
  const { code } = createConnectCode(db, clock.toISOString());
  const login = await fetch(url + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code }),
  });
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
});

afterEach(async () => {
  await close();
});

const get = (path: string): Promise<Response> => fetch(url + path, { headers: { Cookie: cookie } });

async function page(path: string): Promise<string> {
  const res = await get(path);
  expect(res.status).toBe(200);
  return res.text();
}

describe('the Activity page', () => {
  it('shows the newest 50 rows and a link to the next page', async () => {
    for (let i = 0; i < 120; i++) log(new Date(START.getTime() - (120 - i) * MINUTE).toISOString(), { detail: `row ${i}` });
    const html = await page('/activity');
    expect(html.match(/read page/g)).toHaveLength(50);
    expect(html).toContain('row 119</span>');
    expect(html).toContain('row 70</span>');
    expect(html).not.toContain('row 69</span>');
    expect(html).toContain('href="/activity?page=2"');

    const two = await page('/activity?page=2');
    expect(two).toContain('row 69</span>');
    expect(two).toContain('row 20</span>');
    expect(two).toContain('href="/activity?page=3"');

    const three = await page('/activity?page=3');
    expect(three.match(/read page/g)).toHaveLength(20);
    expect(three).toContain('row 0</span>');
    expect(three).not.toContain('?page=4');
  });

  it('shows each row with its time, direction, what, project and actor', async () => {
    log(ago(MINUTE), { action: 'search', projectKey: null, actor: 'Claude Code (read token: laptop)', detail: 'redirect loop' });
    log(ago(2 * MINUTE), { direction: 'in', action: 'note', projectKey: JSONROOM, actor: 'claude.ai' });
    log(ago(3 * MINUTE), { direction: 'in', action: 'delete', projectKey: 'local:alpha', actor: 'collector' });
    log(ago(4 * MINUTE), { direction: 'in', action: 'sync', projectKey: null, actor: 'laptop', detail: '2 uploaded, 0 unchanged' });
    const html = await page('/activity');
    // Each line: the time, an arrow for the direction, what happened, the project and who did it.
    for (const part of ['feed-time', 'feed-dir', 'feed-what', 'feed-project', 'feed-by']) expect(html).toContain(`<span class="${part}"`);
    expect(html).toContain(`<time datetime="${ago(MINUTE)}" data-time="clock"`);
    expect(html).toContain('search');
    expect(html).toContain('redirect loop');
    expect(html).toContain('Claude Code (read token: laptop)');
    expect(html).toContain('note');
    expect(html).toContain('github.com/abdulmuhg/jsonroom');
    expect(html).toContain('deleted');
    expect(html).toContain('<span class="feed-by">collector</span>');
    expect(html).toContain('sync');
    // Friendly directions, not the stored codes.
    expect(html).toContain('saved in');
    expect(html).toContain('read out');
    // No raw tool names leak into the What column.
    expect(html).not.toContain('get_project');
    expect(html).not.toContain('list_projects');
  });

  it('filters by direction and offers the three filter links', async () => {
    log(ago(MINUTE), { direction: 'out', action: 'get_project', detail: 'a read' });
    log(ago(2 * MINUTE), { direction: 'in', action: 'upload', actor: 'collector', detail: 'a save' });
    const all = await page('/activity');
    expect(all).toContain('href="/activity"');
    expect(all).toContain('href="/activity?direction=in"');
    expect(all).toContain('href="/activity?direction=out"');
    expect(all).toContain('a read');
    expect(all).toContain('a save');

    const out = await page('/activity?direction=out');
    expect(out).toContain('a read');
    expect(out).not.toContain('a save');

    const inward = await page('/activity?direction=in');
    expect(inward).toContain('a save');
    expect(inward).not.toContain('a read');
  });

  it('collapses consecutive uploads of one project by one actor within two minutes', async () => {
    const upload = (at: string) => log(at, { direction: 'in', action: 'upload', projectKey: JSONROOM, actor: 'collector' });
    upload(ago(MINUTE));
    upload(ago(MINUTE + 30_000));
    upload(ago(2 * MINUTE));
    // Ten minutes earlier is its own run; a different project breaks the run too.
    upload(ago(12 * MINUTE));
    log(ago(13 * MINUTE), { direction: 'in', action: 'upload', projectKey: 'local:alpha', actor: 'collector' });
    const html = await page('/activity');
    expect(html).toContain('3 sessions');
    expect(html).toContain('1 session');
    expect(html.match(/sessions?<\/b>/g)).toHaveLength(3);
  });

  it("names what started a computer's run under By, and keeps uploads started differently apart", async () => {
    log(ago(MINUTE), { direction: 'in', action: 'sync', projectKey: null, actor: 'collector', detail: '2 uploaded', trigger: 'slash' });
    log(ago(MINUTE + 10_000), { direction: 'in', action: 'upload', projectKey: JSONROOM, actor: 'collector', trigger: 'auto' });
    log(ago(MINUTE + 20_000), { direction: 'in', action: 'upload', projectKey: JSONROOM, actor: 'collector', trigger: 'terminal' });
    log(ago(MINUTE + 30_000), { direction: 'in', action: 'upload', projectKey: JSONROOM, actor: 'collector' });
    const html = await page('/activity');
    expect(html).toContain('collector<span class="sub">/hub-sync</span>');
    expect(html).toContain('collector<span class="sub">auto sync</span>');
    expect(html).toContain('collector<span class="sub">terminal</span>');
    // Three uploads, three ways: none folds into another.
    expect(html.match(/1 session<\/b>/g)).toHaveLength(3);
  });

  it('keeps the direction filter in the pager links', async () => {
    for (let i = 0; i < 60; i++) {
      log(new Date(START.getTime() - (60 - i) * MINUTE).toISOString(), { direction: 'out', detail: `read ${i}` });
      log(new Date(START.getTime() - (60 - i) * MINUTE - 1000).toISOString(), { direction: 'in', action: 'note', detail: `save ${i}` });
    }
    const one = await page('/activity?direction=out');
    // The ampersand is written as a character reference, so the attribute is valid HTML.
    expect(one).toContain('href="/activity?direction=out&amp;page=2"');
    expect(one).not.toContain('save ');

    const two = await page('/activity?direction=out&page=2');
    // Page one is the plain address, so the link back carries only the filter.
    expect(two).toContain('<a href="/activity?direction=out">Newer</a>');
    expect(two).toContain('read 9</span>');
    expect(two).not.toContain('save ');
  });

  it('folds a run of uploads a minute and a half apart into one line', async () => {
    // Each gap is inside the two-minute window, so the chain stays one run however long it is.
    for (let i = 0; i < 4; i++) {
      log(new Date(START.getTime() - i * 90_000).toISOString(), {
        direction: 'in',
        action: 'upload',
        projectKey: JSONROOM,
        actor: 'collector',
      });
    }
    const html = await page('/activity');
    expect(html).toContain('4 sessions');
    expect(html.match(/sessions?<\/b>/g)).toHaveLength(1);
  });

  it('clamps a page number that is not a page instead of failing', async () => {
    for (let i = 0; i < 120; i++) log(new Date(START.getTime() - (120 - i) * MINUTE).toISOString(), { detail: `row ${i}` });
    for (const q of ['?page=0', '?page=-5', '?page=abc', '?page=', '?page=1e9']) {
      const html = await page('/activity' + q);
      expect(html).toContain('row 119</span>');
    }
    // Past the end lands on the last page, not an empty one.
    const far = await page('/activity?page=9999');
    expect(far).toContain('row 0</span>');
    expect(far).not.toContain('?page=10000');
    // An unknown direction is ignored rather than refused.
    const odd = await page('/activity?direction=sideways');
    expect(odd).toContain('row 119</span>');
  });

  it('folds the Feed the same way, through the one shared renderer', async () => {
    for (let i = 0; i < 12; i++) {
      log(new Date(START.getTime() - i * 30_000).toISOString(), {
        direction: 'in',
        action: 'upload',
        projectKey: JSONROOM,
        actor: 'collector',
      });
    }
    // The Feed takes the newest 25 rows; these twelve, being one run, are one line.
    const html = await page('/');
    expect(html).toContain('12 sessions');
    expect(html).not.toContain('upload');
    expect(html).toContain('saved in');
  });

  it('filters by project, keeps the project in the direction chips and the pager, and ignores an unknown key', async () => {
    for (let i = 0; i < 60; i++) {
      log(new Date(START.getTime() - (60 - i) * MINUTE).toISOString(), { projectKey: JSONROOM, detail: `json ${i}` });
      log(new Date(START.getTime() - (60 - i) * MINUTE - 1000).toISOString(), { projectKey: 'local:alpha', detail: `alpha ${i}` });
    }
    const key = encodeURIComponent(JSONROOM);
    const one = await page(`/activity?project=${key}`);
    expect(one).toContain('json 59</span>');
    expect(one).not.toContain('alpha 59</span>');
    // The picker lists the projects with activity and marks the one shown.
    expect(one).toContain(`<option value="${JSONROOM}" selected>`);
    expect(one).toContain('<option value="local:alpha">');
    expect(one).toContain(`href="/activity?direction=in&amp;project=${key}"`);
    expect(one).toContain(`href="/activity?project=${key}&amp;page=2"`);
    // A key with no activity is dropped rather than showing an empty log.
    const odd = await page('/activity?project=nothing-here');
    expect(odd).toContain('json 59</span>');
    expect(odd).toContain('alpha 59</span>');
  });

  it('groups the project picker: recent first, the rest by name, scratch last, same names told apart', async () => {
    // Newest activity first: seven projects, one of them a scratch folder and two called finance-tracker.
    const keys = [
      'github.com/abdulmuhg/zeta',
      'local:scratch-2026-11-19-b47294',
      'github.com/abdulmuhg/finance-tracker',
      'local:finance-tracker',
      JSONROOM,
      'local:alpha',
      'local:beta',
      'local:gamma',
    ];
    for (const [i, k] of keys.entries()) log(new Date(START.getTime() - (i + 1) * MINUTE).toISOString(), { projectKey: k });
    const html = await page('/activity');
    expect(html).toContain('<select id="feed-project" name="project" data-picker>');
    const recent = html.slice(html.indexOf('<optgroup label="Recent">'), html.indexOf('<optgroup label="All projects">'));
    expect(recent.match(/<option /g)).toHaveLength(5);
    expect(recent.indexOf('>zeta<')).toBeLessThan(recent.indexOf('>jsonroom<'));
    expect(recent).toContain('<option value="github.com/abdulmuhg/finance-tracker" data-hint="abdulmuhg">finance-tracker (abdulmuhg)</option>');
    expect(recent).toContain('<option value="local:finance-tracker" data-hint="local">finance-tracker (local)</option>');
    const rest = html.slice(html.indexOf('<optgroup label="All projects">'), html.indexOf('<optgroup label="Scratch">'));
    expect(rest).toMatch(/>beta<\/option><option value="local:gamma">gamma</);
    expect(html).toContain('<optgroup label="Scratch"><option value="local:scratch-2026-11-19-b47294">scratch-2026-11-19-b47294</option></optgroup>');
    // A name used once carries no hint.
    expect(html).toContain('<option value="local:beta">beta</option>');
  });

  it('heads the feed with a day heading for each UTC day, for app.js to redraw in local days', async () => {
    log('2026-10-19T23:30:00.000Z', { detail: 'late' });
    log('2026-10-20T00:00:00.000Z', { detail: 'early' });
    const html = await page('/activity');
    expect(html).toContain('<li class="feed-day" data-day="2026-10-20">2026-10-20</li>');
    expect(html).toContain('<li class="feed-day" data-day="2026-10-19">2026-10-19</li>');
    expect(html.indexOf('data-day="2026-10-20"')).toBeLessThan(html.indexOf('data-day="2026-10-19"'));
  });

  it('says so when there is nothing to show', async () => {
    const html = await page('/activity');
    expect(html).toContain('Nothing yet.');
    expect(html).not.toContain('?page=2');
  });
});

describe('the Projects page', () => {
  it('lists every project with its session count, times and summary', async () => {
    addSession('a', JSONROOM);
    addSession('b', JSONROOM, { at: ago(2 * HOUR) });
    addSession('c', 'local:alpha', { at: ago(3 * HOUR) });
    saveProjectState(db, projectId(JSONROOM), { summary: 'A JSON viewer in the browser.', body: '# jsonroom', model: 'm' }, ago(HOUR), true);
    const html = await page('/projects');
    expect(html).toContain('github.com/abdulmuhg/jsonroom');
    expect(html).toContain('local:alpha');
    expect(html).toContain('A JSON viewer in the browser.');
    expect(html).toContain(`href="/projects/${encodeURIComponent(JSONROOM)}"`);
    expect(html).toContain('href="/projects/local%3Aalpha"');
    // Two main sessions in jsonroom, one in alpha.
    expect(html).toMatch(/>2</);
    expect(html).toContain('No summary yet');
  });

  it('draws each project\'s last 14 days as bars and flags a state page that is out of date', async () => {
    addSession('a', JSONROOM);
    addSession('b', JSONROOM, { at: ago(30 * HOUR) });
    addSession('c', 'local:alpha', { at: ago(40 * 24 * HOUR) });
    saveProjectState(db, projectId(JSONROOM), { summary: 'A JSON viewer.', body: '# jsonroom', model: 'm' }, ago(HOUR), true);
    db.prepare('UPDATE project_states SET dirty = 1').run();
    const html = await page('/projects');
    expect(html).toContain('aria-label="2 sessions active in the last 14 days"');
    // A project quiet for 40 days still gets its chart, all empty.
    expect(html).toContain('aria-label="0 sessions active in the last 14 days"');
    // Two charts of 14 bars each; the Computers icon in the sidebar draws its own, self-closed rect.
    expect(html.match(/<\/rect>/g)).toHaveLength(28);
    expect(html).toContain('<span class="flag warn">page out of date</span>');
    // Bar heights are attributes, never inline styles, which the CSP would block.
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).toContain('data-filter-rows="table.projects"');
  });

  it('says so when no project has been synced yet', async () => {
    const html = await page('/projects');
    expect(html).toContain('No projects yet.');
  });
});

describe('a project page', () => {
  it('shows the rendered state page and the recent sessions and notes', async () => {
    const a = addSession('a', JSONROOM, { title: 'Fix the import' });
    addSession('n1', JSONROOM, { source: 'note', title: 'Remember the schema', at: ago(2 * HOUR) });
    const refused = addSession('r', JSONROOM, { title: 'Secrets inside', at: ago(3 * HOUR) });
    markDigestPending(db, a, ago(HOUR));
    saveDigest(db, {
      sessionRowId: a,
      hash: 'h1',
      model: 'claude',
      body: { goal: 'fix the import', done: [], decisions: [], open_items: [], key_refs: [] },
      text: 'summary of a',
      now: ago(HOUR),
    });
    markDigestPending(db, refused, ago(3 * HOUR));
    refuseDigest(db, refused, 'the transcript holds secrets', ago(3 * HOUR));
    saveProjectState(
      db,
      projectId(JSONROOM),
      { summary: 'A JSON viewer.', body: '## Where things stand\n\nThe **importer** is done.\n\n- next: the exporter', model: 'm' },
      ago(HOUR),
      true,
    );

    const html = await page('/projects/' + encodeURIComponent(JSONROOM));
    expect(html).toContain('github.com/abdulmuhg/jsonroom');
    // The state page is rendered Markdown, not a code block of it.
    expect(html).toContain('<h2>Where things stand</h2>');
    expect(html).toContain('<strong>importer</strong>');
    expect(html).toContain('<li>next: the exporter</li>');
    // Each session and note: title, source, date and digest status.
    expect(html).toContain('Fix the import');
    expect(html).toContain('Remember the schema');
    expect(html).toContain('note');
    expect(html).toContain('claude-code');
    expect(html).toContain('ok');
    expect(html).toContain('refused');
    expect(html).toContain(`<time datetime="${ago(2 * HOUR)}"`);
  });

  it('opens a project whose key holds slashes, and 404s an unknown key', async () => {
    addSession('a', JSONROOM);
    const ok = await get('/projects/' + encodeURIComponent(JSONROOM));
    expect(ok.status).toBe(200);

    const missing = await get('/projects/' + encodeURIComponent('github.com/abdulmuhg/nope'));
    expect(missing.status).toBe(404);
    const body = await missing.text();
    expect(body).toContain('No such project');
    // The 404 is a page with the usual headers, and it names nothing else that is stored.
    expect(missing.headers.get('content-type')).toContain('text/html');
    expect(missing.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    expect(body).not.toContain('jsonroom');
  });

  it('404s a malformed or impossible key instead of failing', async () => {
    addSession('a', JSONROOM);
    for (const path of ['/projects/%zz', '/projects/%', '/projects/', '/projects/github.com/abdulmuhg/jsonroom']) {
      const res = await get(path);
      expect(res.status).toBe(404);
    }
    // An unknown page is still the JSON 404, not a project page.
    const other = await get('/nope');
    expect(other.status).toBe(404);
    expect(other.headers.get('content-type')).toContain('application/json');
  });

  it('renders stored titles and state pages as text, and a javascript: link as plain text', async () => {
    addSession('a', JSONROOM, { title: '<img src=x onerror=alert(1)>' });
    saveProjectState(
      db,
      projectId(JSONROOM),
      { summary: '<script>alert(1)</script>', body: '<script>alert(1)</script>\n\n[x](javascript:alert(1))', model: 'm' },
      ago(HOUR),
      true,
    );
    const html = await page('/projects/' + encodeURIComponent(JSONROOM));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;');
    // The javascript: link keeps its text but is not a link.
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).not.toContain('href="javascript');
    expect(html).not.toMatch(/<[a-z]+[^>]*\son[a-z]+=/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it('escapes a project key that holds markup, on the list and the page', async () => {
    const nasty = 'github.com/me/<img src=x onerror=alert(1)>';
    addSession('a', nasty);
    const list = await page('/projects');
    expect(list).not.toContain('<img');
    expect(list).toContain('&lt;img');
    const html = await page('/projects/' + encodeURIComponent(nasty));
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});

describe('who wrote a summary', () => {
  it('shows the computer, or the server, next to the summary status', async () => {
    const body = { goal: 'g', done: [], decisions: [], open_items: [], key_refs: [] };
    const mine = addSession('mine', JSONROOM);
    const theirs = addSession('theirs', JSONROOM);
    const note = addSession('n1', JSONROOM, { source: 'note' });
    for (const [id, writtenBy, model] of [[mine, 'my-pc', 'claude-sonnet-5-5'], [theirs, null, 'claude-haiku-5-5'], [note, null, 'note']] as const) {
      markDigestPending(db, id, ago(HOUR));
      saveDigest(db, { sessionRowId: id, hash: 'h1', model, body, text: 'x', now: ago(HOUR), writtenBy });
    }
    const html = await page('/projects/' + encodeURIComponent(JSONROOM));
    expect(html).toContain('<td>ok &middot; by my-pc</td>');
    expect(html).toContain('<td>ok &middot; by the server</td>');
    expect(html.match(/<td>ok<\/td>/g)).toHaveLength(1);
  });
});

describe('the Add a computer page', () => {
  const lines = installLines('https://hub.test/', 'ABCD-EFGH');
  const page = (os: 'windows' | 'unix', hubUrl: string | null = 'https://hub.test') => codePage('device', 'ABCD-EFGH', hubUrl, 'csrf-token', os);

  it('installLines gives exactly the two lines', () => {
    expect(lines.unix).toBe('curl -fsSL https://hub.test/install | sh -s -- --code ABCD-EFGH');
    expect(lines.windows).toBe("$env:HUB_CODE='ABCD-EFGH'; irm https://hub.test/install.ps1 | iex");
  });

  it('a device code page shows both lines with the code, the reported OS first', () => {
    const windowsFirst = page('windows');
    const unixFirst = page('unix');
    for (const html of [windowsFirst, unixFirst]) {
      expect(html).toContain('Windows (PowerShell)');
      expect(html).toContain('macOS / Linux');
      expect(html).toContain(escapeHtml(lines.windows));
      expect(html).toContain(escapeHtml(lines.unix));
      expect(html).toContain('>ABCD-EFGH<');
      expect(html).toContain('Or run <code>hub login</code> and enter this code.');
    }
    expect(windowsFirst.indexOf(escapeHtml(lines.windows))).toBeLessThan(windowsFirst.indexOf(escapeHtml(lines.unix)));
    expect(unixFirst.indexOf(escapeHtml(lines.unix))).toBeLessThan(unixFirst.indexOf(escapeHtml(lines.windows)));
  });

  it('each line has a copy button', () => {
    const html = page('windows');
    expect(html).toContain(`data-copy="${escapeHtml(lines.windows)}"`);
    expect(html).toContain(`data-copy="${escapeHtml(lines.unix)}"`);
  });

  it('without a public URL the page shows only the code and hub login', () => {
    const html = page('windows', null);
    expect(html).not.toContain('curl -fsSL');
    expect(html).not.toContain('HUB_CODE');
    expect(html).toContain('hub login --url');
    expect(html).toContain('>ABCD-EFGH<');
  });

  it('a sign-in code page has no install lines', () => {
    expect(codePage('signin', 'ABCD-EFGH', 'https://hub.test', 'csrf-token', 'windows')).not.toContain('data-copy');
  });
});

describe('PostHog pageviews from the routes', () => {
  it('reports each page once: signed in with an opaque per-session value, signed out with none', async () => {
    const calls: { url: string; status: number; html: boolean; viewer: string | null }[] = [];
    cfg.pageview = (req, status, contentType, viewer) => {
      calls.push({ url: req.url ?? '', status, html: contentType.startsWith('text/html'), viewer });
    };
    await page('/projects');
    await fetch(url + '/login');
    await fetch(url + '/activity', { redirect: 'manual' }); // no cookie: redirected to sign-in
    await fetch(url + '/assets/app.css', { headers: { Cookie: cookie } }); // not a page
    await new Promise((r) => setTimeout(r, 50)); // 'finish' fires after the body is sent

    expect(calls.map((c) => [c.url, c.status, c.html])).toEqual([
      ['/projects', 200, true],
      ['/login', 200, true],
      ['/activity', 302, false],
    ]);
    const signedIn = calls[0]!.viewer;
    expect(typeof signedIn).toBe('string');
    expect(signedIn!.length).toBeGreaterThan(16); // the session's random value, never its sequential id
    expect(cookie).not.toContain(signedIn!);
    expect(calls[1]!.viewer).toBeNull();
    expect(calls[2]!.viewer).toBeNull();
  });
});

describe("Claude's lookups in the feed", () => {
  it('says a search or project list that named no project covered all projects', async () => {
    log(ago(MINUTE), { action: 'search', projectKey: null, detail: 'studio1' });
    log(ago(20 * MINUTE), { direction: 'in', action: 'sync', projectKey: null, actor: 'laptop', detail: '1 uploaded, 0 unchanged' });
    const html = await page('/activity');
    expect(html).toContain('<span class="feed-project"><span class="muted">All projects</span></span>');
    // A sync names no project and covers none in particular, so it keeps its dash.
    expect(html).toContain('<span class="feed-project"><span class="muted">—</span></span>');
  });

  it('folds three or more lookups in a row by one app into one line that opens to show them', async () => {
    log(ago(MINUTE), { action: 'search', projectKey: null, detail: 'studio1' });
    log(ago(2 * MINUTE), { action: 'get_project', projectKey: 'local:alpha' });
    log(ago(3 * MINUTE), { action: 'search', projectKey: null, detail: 'guitar' });
    log(ago(4 * MINUTE), { action: 'search', projectKey: null, detail: 'studio1' });
    const html = await page('/activity');
    expect(html.match(/class="feed-burst"/g)).toHaveLength(1);
    expect(html).toContain('<b>looked up 4 things</b> <span class="muted">studio1, guitar</span>');
    expect(html).toContain('<span class="muted">Several projects</span>');
    // The four lines themselves are inside it.
    const inner = html.slice(html.indexOf('<ol class="feed feed-inner">'));
    expect(inner.match(/<li class="feed-row out">/g)).toHaveLength(4);
  });

  it('keeps a save, another app or a long gap out of a burst, and leaves two lookups as they are', async () => {
    log(ago(MINUTE), { action: 'search', projectKey: null, detail: 'a' });
    log(ago(2 * MINUTE), { action: 'search', projectKey: null, detail: 'b' });
    log(ago(3 * MINUTE), { direction: 'in', action: 'note', projectKey: 'local:alpha', detail: 'n' });
    log(ago(4 * MINUTE), { action: 'search', projectKey: null, detail: 'c', actor: 'Claude Duet' });
    log(ago(5 * MINUTE), { action: 'search', projectKey: null, detail: 'd' });
    log(ago(30 * MINUTE), { action: 'search', projectKey: null, detail: 'e' });
    const html = await page('/activity');
    expect(html).not.toContain('feed-burst');
    expect(html.match(/<li class="feed-row /g)).toHaveLength(6);
  });

  it('names one project when every lookup in a burst read it', async () => {
    for (let i = 1; i <= 3; i++) log(ago(i * MINUTE), { action: 'get_project', projectKey: JSONROOM });
    const html = await page('/activity');
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    expect(summary).toContain('<b>looked up 3 things</b></span>');
    expect(summary).toContain('>jsonroom</a>');
  });
});
