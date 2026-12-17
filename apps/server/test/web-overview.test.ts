import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logActivity, recordUploader } from '../src/activity.js';
import { openDb, type Db } from '../src/db.js';
import { failDigest, markDigestPending, refuseDigest } from '../src/digest-store.js';
import { recordUsage } from '../src/usage.js';
import { createConnectCode } from '../src/oauth/store.js';
import { AuthLimiter } from '../src/ratelimit.js';
import type { WebConfig } from '../src/web/routes.js';
import { overviewPage, waitlistPage } from '../src/web/pages.js';
import { addToWaitlist } from '../src/waitlist.js';
import { startServer } from './helpers.js';

const START = new Date('2026-10-20T12:00:00.000Z');
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(START.getTime() - ms).toISOString();

let db: Db;
let url: string;
let close: () => Promise<void>;
let clock: Date;
let cfg: WebConfig;
let dir: string;
let statusPath: string;

const writeStatus = (over: Record<string, unknown> = {}): void => {
  writeFileSync(
    statusPath,
    JSON.stringify({ finished_at: ago(2 * HOUR), local_ok: true, size_bytes: 2048, offsite_configured: true, offsite_ok: true, ...over }),
    'utf8',
  );
};

function addSession(id: string, project: string): number {
  db.prepare('INSERT INTO projects(key, name, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').run(project, project, ago(HOUR));
  const projectId = (db.prepare('SELECT id FROM projects WHERE key = ?').get(project) as { id: number }).id;
  const info = db
    .prepare(
      `INSERT INTO sessions(source, source_session_id, project_id, parent, title, last_activity_at, content_hash, synced_at)
       VALUES ('claude-code', ?, ?, NULL, ?, ?, 'h1', ?)`,
    )
    .run(id, projectId, `title ${id}`, ago(HOUR), ago(HOUR));
  return Number(info.lastInsertRowid);
}

const addSyncRun = (over: { errors?: number } = {}): void => {
  db.prepare('INSERT INTO sync_runs(token_id, finished_at, uploaded, unchanged, errors, received_at) VALUES (1, ?, 2, 205, ?, ?)').run(
    ago(HOUR),
    over.errors ?? 0,
    ago(HOUR),
  );
};

beforeEach(async () => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'hub-overview-'));
  statusPath = join(dir, 'context-hub.json');
  writeStatus();
  clock = START;
  cfg = {
    imageTag: 'deadbee',
    startedAt: ago(HOUR),
    digestsOn: true,
    backupStatusPath: statusPath,
    secureCookies: false,
    publicOrigin: null,
    dailyBudgetUsd: null,
    landing: false,
  };
  const s = await startServer({ db, now: () => clock, limiter: new AuthLimiter(() => clock.getTime()), web: cfg });
  url = s.url;
  close = s.close;
  addSyncRun();
});

afterEach(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

/** Signs in and fetches the Overview page's HTML. */
async function overview(path = '/'): Promise<string> {
  const { code } = createConnectCode(db, clock.toISOString());
  const login = await fetch(url + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code }),
  });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const res = await fetch(url + path, { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  return res.text();
}

describe('the Feed page', () => {
  it('shows the status pills with a healthy status', async () => {
    addSession('a', 'local:alpha');
    const html = await overview();
    expect(html).toContain('<ul class="pills" aria-label="Status">');
    expect(html).toContain('<li class="pill ok"><span class="dot" aria-hidden="true"></span>Healthy</li>');
    expect(html).not.toContain('class="pill bad"');
    expect(html).not.toContain('Problems');
    expect(html).not.toContain('id="notifications"');
    // One project, one session, the run the collector reported and the backup.
    expect(html).toContain('1 session &middot; 1 project');
    expect(html).toMatch(/Sync <time datetime="[^"]+" data-time="ago">/);
    expect(html).toMatch(/Backup <time datetime="[^"]+" data-time="ago">/);
  });

  it('shows model spend: today, calls today and the 30-day total', async () => {
    const call = (at: string) =>
      recordUsage(db, { model: 'claude-haiku-5-5', kind: 'review', project: 'p', input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, at);
    call('2026-10-19T12:00:00.000Z'); // yesterday: $0.50 over the step
    call('2026-10-20T01:00:00.000Z');
    const html = await overview();
    expect(html).toContain('Model spend, 14 days');
    expect(html).toContain('Spend today $0.50');
    expect(html).toContain('<span class="big">$0.50</span> today &middot; $1.00 in 30 days');
    // One bar a day, each with its day and amount, drawn with attributes rather than inline styles.
    expect(html).toContain('<title>2026-10-19: $0.50</title>');
    expect(html).toContain('<title>2026-10-20: $0.50</title>');
    expect(html).toContain('aria-label="Model spend per day, last 14 days"');
  });

  it('names the daily limit on the card when one is set', async () => {
    cfg.dailyBudgetUsd = 5;
    expect(await overview()).toContain('No model calls recorded yet &middot; limit $5.00 a day.');
  });

  it('shows $0.00 and a hint when no call has been recorded', async () => {
    const html = await overview();
    expect(html).toContain('Model spend');
    expect(html).toContain('$0.00');
    expect(html).toContain('No model calls recorded yet');
  });

  it('shows the deployed version and when the server started', async () => {
    const html = await overview();
    expect(html).toContain('Running <code>deadbee</code>');
    expect(html).toContain(`datetime="${ago(HOUR)}"`);
  });

  it('leaves out the version when the image tag is unknown', async () => {
    cfg.imageTag = null;
    const html = await overview();
    expect(html).not.toContain('running');
    expect(html).toContain(`datetime="${ago(HOUR)}"`);
  });

  it('lists problems in a Notifications box that stays closed, with the pill pointing at it', async () => {
    const id = addSession('a', 'local:alpha');
    markDigestPending(db, id, ago(HOUR));
    failDigest(db, id, 'the model timed out', clock.toISOString());
    const html = await overview();
    expect(html).toContain('<a href="#notifications"><span class="dot" aria-hidden="true"></span>1 problem</a>');
    expect(html).not.toContain('>Healthy<');
    expect(html).toContain(
      '<details class="card panel notifications has-problems" id="notifications"><summary><h2>Notifications</h2><span class="muted">1 problem</span></summary><h3>Problems</h3>',
    );
    expect(html).toContain('the model timed out');
    expect(html).toContain('claude-code:a');
  });

  it('lists the computers that upload a project under its page-behind line', async () => {
    const id = addSession('a', 'local:alpha');
    markDigestPending(db, id, ago(HOUR));
    db.prepare("UPDATE digests SET status = 'ok', text = 'x', saved_seq = 1 WHERE session_id = ?").run(id);
    db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (1, 'collector-pc', 'ingest', 'h', ?)").run(ago(HOUR));
    recordUploader(db, 'local:alpha', 1, ago(HOUR));
    const html = await overview();
    expect(html).toContain('The project page for local:alpha is waiting for the next sync of the computer that uploads its sessions.');
    expect(html).toMatch(/<ul><li>collector-pc, last synced <span class="muted"><time datetime="[^"]+" data-time="inline">/);
    // The line links to the project it is about.
    expect(html).toContain('<a class="fix" href="/projects/local%3Aalpha">Open project</a>');
    // Folded to the project's name and how long ago, with the full text under it.
    expect(html).toMatch(
      /<details class="issue"><summary><span class="issue-title">alpha page is out of date<\/span> <span class="muted"><time datetime="[^"]+" data-time="ago">[^<]+<\/time><\/span><\/summary><div class="issue-body"><p>The project page/,
    );
  });

  it('draws saved and read per day above the feed, following the project filter', async () => {
    const at = (h: number) => new Date(START.getTime() - h * HOUR).toISOString();
    const log = (direction: 'in' | 'out', action: 'note' | 'search' | 'sync', projectKey: string | null, h: number) =>
      logActivity(db, { direction, action, projectKey, sessionRef: null, actor: 'claude.ai', detail: null }, at(h));
    log('in', 'note', 'local:alpha', 1);
    log('out', 'search', 'local:alpha', 2);
    log('out', 'search', 'local:beta', 3);
    log('in', 'sync', null, 4);
    const html = await overview();
    expect(html).toContain('<b>1</b> saved <span class="key out"></span><b>2</b> read <span class="muted">in the last 30 days</span>');
    expect(html).toContain('<p class="chart-axis"><span>Sep 21</span><span>Today</span></p>');
    expect(html.match(/<g><title>/g)).toHaveLength(30);
    const one = await overview('/?project=local%3Abeta');
    expect(one).toContain('<b>0</b> saved <span class="key out"></span><b>1</b> read <span class="muted">in the last 30 days for beta</span>');
  });

  it('lists pages that wait on an away computer under that computer and stays healthy', async () => {
    const id = addSession('a', 'local:alpha');
    markDigestPending(db, id, ago(HOUR));
    db.prepare("UPDATE digests SET status = 'ok', text = 'x', saved_seq = 1 WHERE session_id = ?").run(id);
    db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (2, 'PC', 'ingest', 'h2', ?)").run(ago(30 * 24 * HOUR));
    recordUploader(db, 'local:alpha', 2, ago(20 * 24 * HOUR));
    db.prepare('INSERT INTO sync_runs(token_id, finished_at, uploaded, unchanged, errors, received_at) VALUES (2, ?, 0, 0, 0, ?)').run(
      ago(20 * 24 * HOUR),
      ago(20 * 24 * HOUR),
    );
    const html = await overview();
    expect(html).toContain('>Healthy</li>');
    expect(html).toContain('<li class="pill warn"><a href="/computers"><span class="dot" aria-hidden="true"></span>1 computer away</a></li>');
    expect(html).not.toContain('class="pill bad"');
    expect(html).not.toContain('Problems');
    expect(html).toContain(
      '<details class="card panel notifications" id="notifications"><summary><h2>Notifications</h2><span class="muted">1 away</span></summary><h3>Away computers</h3>',
    );
    expect(html).toContain('PC is away: 1 project page waits for its next sync. Last synced');
    expect(html).toContain('<summary><span class="issue-title">PC is away, 1 page waits</span></summary>');
    expect(html).toContain('<li>alpha, behind since');
    // The side panel lists the computer as away.
    expect(html).toMatch(/<li><span class="dot warn" aria-hidden="true"><\/span><span class="name">PC<\/span><span class="muted">away &middot; <time/);
  });

  it('shows a retired computer as one line in the Away box without counting it as away', async () => {
    const id = addSession('a', 'local:alpha');
    markDigestPending(db, id, ago(HOUR));
    db.prepare("UPDATE digests SET status = 'ok', text = 'x', saved_seq = 1 WHERE session_id = ?").run(id);
    db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at, mark, marked_at) VALUES (2, 'PC', 'ingest', 'h2', ?, 'retired', ?)").run(
      ago(30 * 24 * HOUR),
      ago(HOUR),
    );
    recordUploader(db, 'local:alpha', 2, ago(20 * 24 * HOUR));
    const html = await overview();
    expect(html).toContain('>Healthy</li>');
    expect(html).not.toContain('computer away');
    expect(html).toContain('<summary><h2>Notifications</h2><span class="muted">1 retired</span></summary><h3>Away computers</h3>');
    expect(html).toContain('PC is retired: 1 project page hidden until it syncs again.');
    expect(html).not.toContain('alpha, behind since');
  });

  it('marks a refused summary as a notice and stays healthy', async () => {
    const id = addSession('a', 'local:alpha');
    markDigestPending(db, id, ago(HOUR));
    refuseDigest(db, id, 'the transcript holds secrets', clock.toISOString());
    const html = await overview();
    expect(html).toContain('>Healthy</li>');
    expect(html).not.toContain('class="pill bad"');
    expect(html).not.toContain('Problems');
    expect(html).toContain('1 summary refused');
    expect(html).toContain('<summary><h2>Notifications</h2><span class="muted">1 notice</span></summary><h3>Notices</h3>');
    expect(html).toContain("won't be retried until the session changes");
    expect(html).toContain('the transcript holds secrets');
  });

  it('says there is no backup status yet when the file is missing', async () => {
    cfg.backupStatusPath = null;
    const html = await overview();
    expect(html).toContain('No backup yet');
    expect(html).toContain('>Healthy</li>');
  });

  it('shows the latest 25 activity rows and a link to Activity', async () => {
    for (let i = 0; i < 30; i++) {
      logActivity(
        db,
        { direction: 'out', action: 'get_project', projectKey: 'local:alpha', sessionRef: null, actor: 'claude.ai', detail: `row ${i}` },
        new Date(START.getTime() - (30 - i) * 60_000).toISOString(),
      );
    }
    const html = await overview();
    expect(html).toContain('<a href="/activity">See all activity</a>');
    expect(html).toContain('row 29<');
    expect(html).toContain('row 5<');
    expect(html).not.toContain('row 4<');
    // The What column names the action in plain words, not the MCP tool name behind it.
    expect(html).not.toContain('get_project');
    expect(html.match(/read page/g)).toHaveLength(25);
  });

  it('escapes stored text and renders times as UTC time elements', async () => {
    addSession('a', '<script>alert(1)</script>');
    logActivity(
      db,
      { direction: 'out', action: 'search', projectKey: '<script>alert(1)</script>', sessionRef: null, actor: '"><b>x', detail: '<img onerror=x>' },
      ago(60_000),
    );
    const html = await overview();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img onerror=x>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toMatch(/<time datetime="2026-10-20T[^"]+Z"[^>]*>[^<]*UTC<\/time>/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    // No tag carries an inline handler; the stored text that looks like one is escaped into a cell.
    expect(html).not.toMatch(/<[a-z]+[^>]*\son[a-z]+=/);
    expect(html).not.toContain('<img');
  });

  it('reads the clock it is given, not the wall clock', async () => {
    addSyncRun();
    // Four days on, the same run has gone quiet.
    clock = new Date(START.getTime() + 4 * 24 * HOUR);
    const html = await overview();
    expect(html).toContain('class="pill bad"');
    expect(html).toMatch(/no sync run/i);
    expect(html).toContain('<a class="fix" href="/computers">See computers</a>');
  });
});

describe('the waitlist', () => {
  const on = () => overviewPage(db, { ...cfg, landing: true }, START.toISOString(), 'csrf');

  it('shows a count in the side panel only when LANDING is on, and lists who joined on its own page', () => {
    addToWaitlist(db, 'ada@example.com', new Date(START.getTime() - 60_000).toISOString());
    addToWaitlist(db, 'grace@example.com', START.toISOString());
    const html = on();
    expect(html).toContain('<h2>Waitlist</h2>');
    expect(html).toContain('<span class="big">2</span> people want to hear when the hosted hub opens.');
    expect(html).toContain('<a href="/waitlist">Open the waitlist</a>');
    // The addresses stay off the Feed.
    expect(html).not.toContain('ada@example.com');
    const off = overviewPage(db, { ...cfg, landing: false }, START.toISOString(), 'csrf');
    expect(off).not.toContain('Waitlist');
    const page = waitlistPage(db, 'csrf');
    expect(page).toContain('2 people want to hear when the hosted hub opens.');
    expect(page.indexOf('grace@example.com')).toBeLessThan(page.indexOf('ada@example.com'));
  });

  it('serves the waitlist page only when LANDING is on', async () => {
    const { code } = createConnectCode(db, clock.toISOString());
    const login = await fetch(url + '/login', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code }),
    });
    const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
    expect((await fetch(url + '/waitlist', { headers: { Cookie: cookie } })).status).toBe(404);
    cfg.landing = true;
    const res = await fetch(url + '/waitlist', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<h1>Waitlist</h1>');
    // Signed out, it is a page like the others: off to the sign-in page.
    const out = await fetch(url + '/waitlist', { redirect: 'manual' });
    expect(out.status).toBe(302);
  });

  it('says so when nobody has joined, and counts one person as one', () => {
    expect(waitlistPage(db, 'csrf')).toContain('Nobody has joined yet.');
    addToWaitlist(db, 'ada@example.com', START.toISOString());
    expect(waitlistPage(db, 'csrf')).toContain('1 person wants to hear when the hosted hub opens.');
    expect(on()).toContain('<span class="big">1</span> person wants');
  });

  it('escapes what was typed into the form', () => {
    db.prepare('INSERT INTO waitlist(email, created_at) VALUES (?, ?)').run('<b>x</b>@example.com', START.toISOString());
    const html = waitlistPage(db, 'csrf');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;@example.com');
    expect(html).not.toContain('<b>x</b>');
  });

  it('shows the newest 50 and says how many more there are', () => {
    const insert = db.prepare('INSERT INTO waitlist(email, created_at) VALUES (?, ?)');
    for (let i = 0; i < 53; i++) insert.run(`u${i}@example.com`, new Date(START.getTime() - i * 1000).toISOString());
    const html = waitlistPage(db, 'csrf');
    expect(html).toContain('u0@example.com');
    expect(html).toContain('u49@example.com');
    expect(html).not.toContain('u50@example.com');
    expect(html).toContain('and 3 more');
    expect(html).toContain('hub-admin waitlist');
  });
});
