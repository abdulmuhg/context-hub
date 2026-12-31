import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { createConnectCode } from '../src/oauth/store.js';
import { CSP } from '../src/web/html.js';
import { parseSwitch, type WebConfig } from '../src/web/routes.js';
import { countWaitlist, listWaitlist, WAITLIST_MAX } from '../src/waitlist.js';
import { startServer } from './helpers.js';

const NOW = new Date('2026-11-15T12:00:00.000Z');

let db: Db;
let url: string;
let offUrl: string;
let cookie: string;
const closers: Array<() => Promise<void>> = [];

const config = (landing: boolean): WebConfig => ({
  imageTag: null,
  startedAt: NOW.toISOString(),
  digestsOn: false,
  backupStatusPath: null,
  secureCookies: false,
  publicOrigin: null,
  dailyBudgetUsd: null,
  landing,
});

beforeEach(async () => {
  db = openDb(':memory:');
  const on = await startServer({ db, now: () => NOW, web: config(true) });
  const off = await startServer({ db: openDb(':memory:'), now: () => NOW, web: config(false) });
  url = on.url;
  offUrl = off.url;
  closers.push(on.close, off.close);
  const { code } = createConnectCode(db, NOW.toISOString());
  const login = await fetch(url + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code }),
  });
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

describe('the landing page', () => {
  it('shows the landing page at / to a signed-out visitor when LANDING is on', async () => {
    const res = await fetch(`${url}/`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Your AI assistants forget. Your hub does not.');
    expect(html).toContain('docker compose up -d');
    expect(html).toContain('<form method="post" action="/waitlist"');
    expect(html).toContain('not open yet');
    expect(html).toContain('href="/login"');
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(html).not.toMatch(/\sstyle=|<style/);
    expect(res.headers.get('content-security-policy')).toBe(CSP);
  });

  it('answers the common questions without any script', async () => {
    const html = await (await fetch(`${url}/`)).text();
    expect(html).toContain('<h2>Questions</h2>');
    expect((html.match(/<details/g) ?? []).length).toBe(5);
    for (const q of ['What gets uploaded?', 'Which assistants does it work with?', 'What does it cost?', 'Can a team share one hub?', 'What if I stop using it?']) {
      expect(html).toContain(`<summary>${q}</summary>`);
    }
    expect(html).not.toMatch(/\sstyle=|<style/);
  });

  it('points to the try-it-locally guide', async () => {
    const html = await (await fetch(`${url}/`)).text();
    expect(html).toContain('No server yet?');
    expect(html).toContain('href="https://github.com/abdulmuhg/context-hub/blob/main/docs/try-locally.md"');
  });

  it('still shows the Feed at / to a signed-in browser', async () => {
    const html = await (await fetch(`${url}/`, { headers: { cookie } })).text();
    expect(html).toContain('<h1 class="sr">Feed</h1>');
  });

  it('redirects / to /login when LANDING is off', async () => {
    const res = await fetch(`${offUrl}/`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });

  it('serves the landing stylesheet', async () => {
    const href = /href="(\/assets\/landing\.css[^"]*)"/.exec(await (await fetch(`${url}/`)).text())![1]!;
    const res = await fetch(`${url}${href}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/css/);
  });

  it('the sign-in page links back to the landing page only when it is on', async () => {
    expect(await (await fetch(`${url}/login`)).text()).toContain('<a href="/">What is context-hub?</a>');
    const off = await (await fetch(`${offUrl}/login`)).text();
    expect(off).not.toContain('What is context-hub?');
    expect(off).toContain('hub connect');
  });

  it('an on/off setting accepts on and off and refuses anything else', () => {
    expect(parseSwitch('LANDING', undefined)).toBe(false);
    expect(parseSwitch('LANDING', '')).toBe(false);
    expect(parseSwitch('LANDING', 'off')).toBe(false);
    expect(parseSwitch('LANDING', 'on')).toBe(true);
    expect(parseSwitch('HOME_GRAPH', '', true)).toBe(true);
    expect(parseSwitch('HOME_GRAPH', 'off', true)).toBe(false);
    expect(() => parseSwitch('LANDING', 'yes')).toThrow(/LANDING must be on or off/);
  });
});

describe('share tags and robots.txt', () => {
  const DESCRIPTION = 'One private briefing per project, written from your Claude Code, Codex and Antigravity sessions. Self-hosted and open source.';
  let originUrl: string;

  beforeEach(async () => {
    const cfg = config(true);
    cfg.publicOrigin = 'https://hub.example.com';
    const s = await startServer({ db: openDb(':memory:'), now: () => NOW, web: cfg });
    originUrl = s.url;
    closers.push(s.close);
  });

  it('carries share tags built from the public address', async () => {
    const html = await (await fetch(`${originUrl}/`)).text();
    expect(html).toContain(`<meta name="description" content="${DESCRIPTION}">`);
    expect(html).toContain('<meta property="og:title" content="context-hub: your AI assistants forget, your hub does not">');
    expect(html).toContain(`<meta property="og:description" content="${DESCRIPTION}">`);
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain('<meta property="og:url" content="https://hub.example.com/">');
    expect(html).toContain('<meta property="og:image" content="https://hub.example.com/apple-touch-icon.png">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).toContain('<link rel="canonical" href="https://hub.example.com/">');
  });

  it('leaves out the address tags when no public address is set', async () => {
    const html = await (await fetch(`${url}/`)).text();
    expect(html).toContain('<meta name="description"');
    expect(html).not.toContain('og:url');
    expect(html).not.toContain('og:image');
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('null');
  });

  it('robots.txt lets crawlers read only the landing page when it is on', async () => {
    const res = await fetch(`${url}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await res.text()).toBe('User-agent: *\nAllow: /$\nDisallow: /\n');
  });

  it('robots.txt keeps crawlers out entirely when the landing page is off', async () => {
    expect(await (await fetch(`${offUrl}/robots.txt`)).text()).toBe('User-agent: *\nDisallow: /\n');
  });
});

describe('the waitlist form', () => {
  let wUrl: string;
  let wDb: Db;
  let offDb: Db;
  let wOffUrl: string;
  let originUrl: string;
  let originCfg: WebConfig;
  const closeAll: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    wDb = openDb(':memory:');
    offDb = openDb(':memory:');
    const a = await startServer({ db: wDb, now: () => NOW, web: config(true) });
    const b = await startServer({ db: offDb, now: () => NOW, web: config(false) });
    originCfg = config(true);
    const c = await startServer({ db: openDb(':memory:'), now: () => NOW, web: originCfg });
    originCfg.publicOrigin = c.url; // this server is started with publicOrigin set to its own address
    wUrl = a.url;
    wOffUrl = b.url;
    originUrl = c.url;
    closeAll.push(a.close, b.close, c.close);
  });

  afterEach(async () => {
    await Promise.all(closeAll.splice(0).map((c) => c()));
  });

  const post = (base: string, body: string, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${base}/waitlist`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body,
    });

  it('stores a new address, lowercased, and thanks the visitor', async () => {
    const res = await post(wUrl, 'email=%20Ada%40Example.com%20');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('You are on the list');
    expect(html).not.toContain('ada@example.com');
    expect(listWaitlist(wDb).map((r) => r.email)).toEqual(['ada@example.com']);
  });

  it('answers a repeat exactly like a first time', async () => {
    const first = await (await post(wUrl, 'email=ada%40example.com')).text();
    const again = await post(wUrl, 'email=ada%40example.com');
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(first);
    expect(countWaitlist(wDb)).toBe(1);
  });

  it.each(['', 'email=', 'email=nope', `email=${'a'.repeat(300)}%40x.co`, 'other=1'])('refuses %j with the form again', async (body) => {
    const res = await post(wUrl, body);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('That does not look like an email address.');
    expect(countWaitlist(wDb)).toBe(0);
  });

  it('refuses a waitlist body over the limit and keeps answering', async () => {
    // A good address with padding after it: only the size limit can refuse this one.
    const res = await post(wUrl, `email=ada%40example.com&pad=${'a'.repeat(10_000)}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('That does not look like an email address.');
    expect(countWaitlist(wDb)).toBe(0);
    expect((await post(wUrl, 'email=ada%40example.com')).status).toBe(200);
  });

  it('refuses a gzip-marked waitlist body', async () => {
    const res = await post(wUrl, 'email=ada%40example.com', { 'content-encoding': 'gzip' });
    expect(res.status).toBe(400);
    expect(countWaitlist(wDb)).toBe(0);
  });

  it('is a 404 that stores nothing when LANDING is off', async () => {
    expect((await post(wOffUrl, 'email=ada%40example.com')).status).toBe(404);
    expect(countWaitlist(offDb)).toBe(0);
  });

  it('keeps the thank-you page out of search results', async () => {
    const html = await (await post(wUrl, 'email=ada%40example.com')).text();
    expect(html).toContain('<meta name="robots" content="noindex">');
  });

  it('thanks a bot that fills the hidden field and keeps nothing', async () => {
    const res = await post(wUrl, 'email=bot%40example.com&website=http%3A%2F%2Fspam.example');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('You are on the list');
    expect(countWaitlist(wDb)).toBe(0);
  });

  it('has a hidden field that people do not fill', async () => {
    const html = await (await fetch(`${wUrl}/`)).text();
    expect(html).toContain('name="website"');
    expect(html).toContain('class="waitlist-trap" aria-hidden="true"');
  });

  it('refuses a post from another origin', async () => {
    expect((await post(originUrl, 'email=ada%40example.com', { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('blocks the eleventh post in five minutes, without blocking sign-in', async () => {
    for (let i = 0; i < 10; i++) await post(wUrl, `email=u${i}%40example.com`);
    const res = await post(wUrl, 'email=u10%40example.com');
    expect(res.status).toBe(429);
    expect(await res.text()).toContain('Too many tries from this address.');
    expect(countWaitlist(wDb)).toBe(10);
    const login = await fetch(`${wUrl}/login`, { method: 'POST', body: 'code=WRONG', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(login.status).toBe(200);
    expect(await login.text()).toContain('wrong or has expired');
  });

  it('says the waitlist is full with a 503 and stores nothing more', async () => {
    const insert = wDb.prepare('INSERT INTO waitlist(email, created_at) VALUES (?, ?)');
    wDb.transaction(() => {
      for (let i = 0; i < WAITLIST_MAX; i++) insert.run(`u${i}@example.com`, NOW.toISOString());
    })();
    const res = await post(wUrl, 'email=late%40example.com');
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('The waitlist is full right now.');
    expect(countWaitlist(wDb)).toBe(WAITLIST_MAX);
  });
});

describe('the privacy page', () => {
  it('explains the waitlist, cookies and outside requests, and is linked from the landing page', async () => {
    const res = await fetch(`${url}/privacy`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>Privacy</h1>');
    expect(html).toContain('email address and the time you joined');
    expect(html).toContain('Visitors get no cookies');
    expect(html).toContain('does not send page views');
    expect(html).toContain('Ask the owner of this hub');
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    const landing = await (await fetch(`${url}/`, { redirect: 'manual' })).text();
    expect(landing).toContain('href="/privacy"');
  });

  it('gives the configured contact address and says when page views go to PostHog', async () => {
    const s = await startServer({
      db: openDb(':memory:'),
      now: () => NOW,
      web: { ...config(true), privacyContact: 'owner@example.com', pageview: () => {} },
    });
    closers.push(s.close);
    const html = await (await fetch(`${s.url}/privacy`)).text();
    expect(html).toContain('href="mailto:owner@example.com"');
    expect(html).toContain('PostHog');
  });

  it('does not exist while the landing page is off', async () => {
    const res = await fetch(`${offUrl}/privacy`, { redirect: 'manual' });
    expect(res.status).toBe(404);
  });
});

describe('an address the hub does not have', () => {
  const html = { Accept: 'text/html,application/xhtml+xml' };

  it('shows a browser a page with a way home', async () => {
    const res = await fetch(`${url}/no-such-page`, { headers: html });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('text/html');
    const body = await res.text();
    expect(body).toContain('Page not found');
    expect(body).toContain('href="/"');
  });

  it('keeps JSON for tools and for API paths', async () => {
    const plain = await fetch(`${url}/no-such-page`);
    expect(plain.status).toBe(404);
    expect(await plain.json()).toEqual({ error: 'Not found' });
    const api = await fetch(`${url}/api/no-such-thing`, { headers: html });
    expect(api.status).toBe(404);
    expect(api.headers.get('content-type')).toContain('application/json');
  });
});
