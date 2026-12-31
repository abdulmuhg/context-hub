import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PageviewCapture } from '../analytics.js';
import type { Db } from '../db.js';
import type { AuthLimiter } from '../ratelimit.js';
import { consumeConnectCode, createConnectCode, renameGrant, revokeGrant } from '../oauth/store.js';
import { markComputer } from '../devices.js';
import { revokeToken } from '../tokens.js';
import { addToWaitlist, normalizeEmail } from '../waitlist.js';
import { isAsset, serveAsset } from './assets.js';
import { landingPage, privacyPage, robotsTxt, waitlistThanksPage } from './landing.js';
import { addTool, hideTag, mergeTags, refreshTags, renameTag, separateTag } from '../tags.js';
import { parseTagId, shownTag, tagNotFoundPage, tagPage, tagsPage } from './tags.js';
import { setWorkProjects } from '../graph.js';
import { graphPage } from './graph.js';
import { mergeProject, projectFamily, separateProject } from '../project-merges.js';
import { decisionsPage, parseDecisions, projectAddress, projectHomePage } from './project.js';
import { parseAt, parseSearchQuery, SEARCH_BAR, searchPage, sessionNotFoundPage, sessionPage } from './explore.js';
import { homePage, looseEndsPage } from './home.js';
import { atTopOfContent, forbiddenPage, redirectTo, securityHeaders, sendDocument, signInPage, withHomeNav } from './html.js';
import {
  activityPage,
  codePage,
  computersPage,
  codeRefusedPage,
  disconnectConfirmPage,
  disconnectNotFoundPage,
  findDisconnectTarget,
  markNotFoundPage,
  overviewPage,
  renameNotFoundPage,
  parseActivityQuery,
  projectNotFoundPage,
  projectPage,
  projectsPage,
  signInsPage,
  waitlistPage,
} from './pages.js';
import { checkWebSession, clearedCookie, createWebSession, parseCookies, revokeWebSession, sameCsrf, sessionCookie } from './session.js';

/** The most bytes the public waitlist form may send. */
export const WAITLIST_MAX_BODY = 4096;

export interface WebConfig {
  imageTag: string | null;
  startedAt: string;
  digestsOn: boolean;
  backupStatusPath: string | null;
  secureCookies: boolean;
  /** The hub's own origin, used to refuse cross-site actions. Null when PUBLIC_URL is unset (tests, local runs). */
  publicOrigin: string | null;
  /** The daily limit on model spend in US dollars (UTC day), or null for none. */
  dailyBudgetUsd: number | null;
  /** Show the public landing page at / to signed-out visitors (LANDING=on). Off by default. */
  landing: boolean;
  /** Search and readable sessions in the dashboard (EXPLORE=on). Off by default. */
  explore?: boolean;
  /** The graph on the home page, which EXPLORE=on opens on (HOME_GRAPH=off takes it away). */
  homeGraph?: boolean;
  /** The address the privacy page gives for removal requests (PRIVACY_CONTACT). Left out, the page says to ask the hub's owner. */
  privacyContact?: string;
  /** Server-side PostHog pageviews; main.ts leaves it out when POSTHOG_KEY is unset. */
  pageview?: PageviewCapture;
}

export interface WebCtx {
  db: Db;
  cfg: WebConfig;
  limiter: AuthLimiter;
  /** A second limiter, so waitlist posts never count against sign-in. */
  waitlistLimiter: AuthLimiter;
  address: string;
  now: () => string;
  /** Reads the request body; `limit` (bytes) replaces the 20 MB default for this call. */
  readBody: (limit?: number) => Promise<Buffer>;
}

/** The browser session behind the current request. */
export interface WebSession {
  id: number;
  csrf: string;
}

/** Pages that need a session. `/projects/<key>` keeps its percent-encoded key, so it is matched by prefix. */
const PAGES = new Set(['/', '/activity', '/projects', '/computers', '/sign-ins']);
const PROJECT_PREFIX = '/projects/';
const isPage = (path: string): boolean => PAGES.has(path) || path.startsWith(PROJECT_PREFIX);
const SESSION_PREFIX = '/sessions/';
const TAG_PREFIX = '/tags/';
const TAG_ACTIONS = new Set(['/tags/add', '/tags/rename', '/tags/merge', '/tags/separate', '/tags/hide', '/tags/show']);
const EXPLORE_PAGES = new Set(['/search', '/tags', '/graph', '/sync', '/loose-ends']);
/** The pages a signed-in GET may ask for. The waitlist page exists only while the landing page is on, EXPLORE_PAGES, sessions and tags only with EXPLORE=on. */
const isDashboardPage = (path: string, cfg: WebConfig): boolean =>
  isPage(path) || (cfg.landing && path === '/waitlist') || (cfg.explore === true && (EXPLORE_PAGES.has(path) || path.startsWith(SESSION_PREFIX) || path.startsWith(TAG_PREFIX)));

/**
 * The key or id in `/projects/<encodeURIComponent(key)>` and `/sessions/<encodeURIComponent(id)>`. The path is still percent-encoded here,
 * so a key with slashes is one segment; a segment that is empty, holds a real slash or is malformed
 * (`%zz`) is no key at all, and the caller answers the 404 page rather than failing.
 */
function segmentAfter(prefix: string, path: string): string | null {
  const raw = path.slice(prefix.length);
  if (raw === '' || raw.includes('/')) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** The POST forms the dashboard owns. `/sign-ins/disconnect` is Task 8's; it is listed so no POST path is ambiguous. */
const ACTIONS = new Set(['/logout', '/sign-ins/disconnect', '/sign-ins/code', '/sign-ins/mark', '/sign-ins/rename']);

/** An on/off setting such as LANDING: `on` is on, `off` is off, unset or empty is `unset`, anything else is a mistake worth stopping for. */
export function parseSwitch(name: string, raw: string | undefined, unset = false): boolean {
  const v = raw?.trim().toLowerCase() ?? '';
  if (v === '') return unset;
  if (v === 'off') return false;
  if (v === 'on') return true;
  throw new Error(`${name} must be on or off`);
}

/**
 * Whether the browser cookie is marked `Secure`. Keyed off the scheme, not the host: a
 * `Secure` cookie is dropped on any plain-http origin, and `PUBLIC_URL` also allows
 * `http://127.0.0.1` and `http://[::1]` besides `http://localhost`.
 */
export function secureCookiesFor(publicUrl: string | undefined): boolean {
  return publicUrl?.startsWith('https://') ?? false;
}

function currentSession(req: IncomingMessage, ctx: WebCtx): WebSession | null {
  const value = parseCookies(req.headers.cookie)['hub_session'] ?? '';
  return checkWebSession(ctx.db, value, ctx.now());
}

/**
 * Whether the browser's `Origin` is this hub's. An absent header is allowed (a plain form post
 * from an older browser); a present one that differs is a cross-site submission. Skipped when no
 * public origin is configured, where `SameSite=Strict` and the anti-forgery field still apply.
 */
export function originAllowed(req: IncomingMessage, cfg: WebConfig): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '' || cfg.publicOrigin === null) return true;
  return origin === cfg.publicOrigin;
}

/**
 * The two checks every action carries, beyond `SameSite=Strict`: the per-session anti-forgery
 * field, and the browser's `Origin` when it sends one. Shared so every POST form is checked alike.
 */
export function actionAllowed(req: IncomingMessage, form: URLSearchParams, session: WebSession, cfg: WebConfig): boolean {
  return originAllowed(req, cfg) && sameCsrf(form.get('csrf') ?? '', session.csrf);
}

async function login(req: IncomingMessage, res: ServerResponse, ctx: WebCtx): Promise<void> {
  // Refused before the code is read, so a hostile page cannot spend the owner's tries and
  // get their address blocked by submitting guesses from the owner's browser.
  if (!originAllowed(req, ctx.cfg)) return forbiddenPage(res);
  // The address is checked before the code, so a blocked address cannot keep guessing.
  if (ctx.limiter.isBlocked(ctx.address)) return signInPage(res, { wrongCode: false, blocked: true, landing: ctx.cfg.landing });
  const form = new URLSearchParams((await ctx.readBody()).toString('utf8'));
  const now = ctx.now();
  if (!consumeConnectCode(ctx.db, form.get('code') ?? '', now)) {
    ctx.limiter.recordFailure(ctx.address);
    return signInPage(res, { wrongCode: true, blocked: false, landing: ctx.cfg.landing });
  }
  const { cookie } = createWebSession(ctx.db, now);
  res.setHeader('Set-Cookie', sessionCookie(cookie, ctx.cfg.secureCookies));
  redirectTo(res, '/');
}

/**
 * The landing page's waitlist form. Every post that gets past the origin check counts against the
 * address (not only bad ones), so the form cannot be used to fill the table quickly. A repeat
 * address gets the same thank-you page as a new one, so the form never says who is listed.
 */
async function joinWaitlist(req: IncomingMessage, res: ServerResponse, ctx: WebCtx): Promise<void> {
  if (!originAllowed(req, ctx.cfg)) return forbiddenPage(res);
  if (ctx.waitlistLimiter.isBlocked(ctx.address)) return sendDocument(res, 429, landingPage('busy', ctx.cfg.publicOrigin));
  ctx.waitlistLimiter.recordFailure(ctx.address);
  let form: URLSearchParams;
  try {
    form = new URLSearchParams((await ctx.readBody(WAITLIST_MAX_BODY)).toString('utf8'));
  } catch {
    return sendDocument(res, 400, landingPage('invalid', ctx.cfg.publicOrigin));
  }
  // The hidden field is empty for people; a bot that fills it is thanked like anyone, and nothing is kept.
  if ((form.get('website') ?? '') !== '') return sendDocument(res, 200, waitlistThanksPage());
  const email = normalizeEmail(form.get('email'));
  if (email === null) return sendDocument(res, 400, landingPage('invalid', ctx.cfg.publicOrigin));
  if (addToWaitlist(ctx.db, email, ctx.now()) === 'full') return sendDocument(res, 503, landingPage('full', ctx.cfg.publicOrigin));
  sendDocument(res, 200, waitlistThanksPage());
}

function logout(res: ServerResponse, session: WebSession, ctx: WebCtx): void {
  revokeWebSession(ctx.db, session.id, ctx.now());
  res.setHeader('Set-Cookie', clearedCookie(ctx.cfg.secureCookies));
  redirectTo(res, '/login');
}

/**
 * Disconnects a sign-in in two steps. The first post only shows what disconnecting costs; the
 * second, carrying `confirm`, revokes. The kind and the wording come from the database, so no
 * form can make the page understate what it is about to cut off, and disconnecting the browser
 * that asked also clears its cookie and sends it to the sign-in page.
 */
function disconnect(res: ServerResponse, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  const target = findDisconnectTarget(ctx.db, form.get('kind') ?? '', form.get('id') ?? '', session.id);
  if (target === null) return answer(res, ctx, 404, disconnectNotFoundPage(session.csrf));
  if (form.get('confirm') !== 'yes') return answer(res, ctx, 200, disconnectConfirmPage(target, session.csrf));
  const now = ctx.now();
  if (target.kind === 'grant') revokeGrant(ctx.db, target.id, now);
  else if (target.kind === 'token') revokeToken(ctx.db, target.id, now);
  else revokeWebSession(ctx.db, target.id, now);
  if (target.kind === 'browser' && target.isCurrent) {
    res.setHeader('Set-Cookie', clearedCookie(ctx.cfg.secureCookies));
    return redirectTo(res, '/login');
  }
  redirectTo(res, '/sign-ins');
}

/** Marks a connected computer away or retired, or clears the mark. Anything else, or an id naming no live computer, is a 404 that marks nothing. */
function mark(res: ServerResponse, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  const raw = form.get('id') ?? '';
  const value = form.get('mark');
  const choice = value === 'away' || value === 'retired' ? value : value === 'clear' ? null : undefined;
  // Digits only and a safe size, so nothing odd reaches the bind parameter.
  const ok = /^\d{1,15}$/.test(raw) && choice !== undefined && markComputer(ctx.db, Number(raw), choice, ctx.now());
  if (!ok) return answer(res, ctx, 404, markNotFoundPage(session.csrf));
  redirectTo(res, '/computers');
}

/** Names a connected Claude app, or clears its name with an empty one. An id naming no live connection is a 404 that changes nothing. */
function rename(res: ServerResponse, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  const raw = form.get('id') ?? '';
  const ok = /^\d{1,15}$/.test(raw) && renameGrant(ctx.db, Number(raw), form.get('label') ?? '');
  if (!ok) return answer(res, ctx, 404, renameNotFoundPage(session.csrf));
  redirectTo(res, '/sign-ins');
}

/** Answers an action with a page, with the links the other pages have. */
const answer = (res: ServerResponse, ctx: WebCtx, status: number, html: string): void => sendDocument(res, status, ctx.cfg.explore === true ? withHomeNav(html) : html);

const toProject = (res: ServerResponse, key: string): void => redirectTo(res, `${PROJECT_PREFIX}${encodeURIComponent(key)}`);

/** Shows one project under another from now on. Nothing stored moves. With no project picked it only goes back. */
function merge(res: ServerResponse, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  const into = form.get('into') ?? '';
  const older = form.get('key') ?? '';
  if (projectFamily(ctx.db, into).length === 0) return answer(res, ctx, 404, projectNotFoundPage(session.csrf));
  if (older !== '' && !mergeProject(ctx.db, older, into, ctx.now())) return answer(res, ctx, 404, projectNotFoundPage(session.csrf));
  toProject(res, into);
}

/** Shows an older name as its own project again, and opens it. */
function separate(res: ServerResponse, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  const key = form.get('key') ?? '';
  if (!separateProject(ctx.db, key)) return answer(res, ctx, 404, projectNotFoundPage(session.csrf));
  toProject(res, key);
}

/** The owner's changes to a tag: each opens the tag it leaves behind, or the list. An id naming no tag is a 404 that changes nothing. */
function changeTag(res: ServerResponse, action: string, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  if (action === 'add') {
    const added = addTool(ctx.db, form.get('name') ?? '', form.get('words') ?? '', ctx.now());
    return added === null ? answer(res, ctx, 400, tagsPage(ctx.db, session.csrf, true)) : redirectTo(res, `${TAG_PREFIX}${added}`);
  }
  const id = parseTagId(form.get('id'));
  const into = form.get('into') ?? '';
  const ok =
    id !== null &&
    (action === 'rename'
      ? renameTag(ctx.db, id, form.get('label') ?? '')
      : action === 'merge'
        ? into === '' || mergeTags(ctx.db, id, parseTagId(into) ?? -1)
        : action === 'separate'
          ? separateTag(ctx.db, id)
          : hideTag(ctx.db, id, action === 'hide'));
  if (!ok) return answer(res, ctx, 404, tagNotFoundPage(session.csrf));
  redirectTo(res, action === 'hide' ? '/tags' : `${TAG_PREFIX}${id}`);
}

/** Issues a one-time code of the asked purpose and shows it once; any other purpose is a 400 and stores nothing. */
function issueCode(req: IncomingMessage, res: ServerResponse, form: URLSearchParams, session: WebSession, ctx: WebCtx): void {
  const purpose = form.get('purpose');
  if (purpose !== 'signin' && purpose !== 'device') {
    return answer(res, ctx, 400, codeRefusedPage(session.csrf));
  }
  const { code } = createConnectCode(ctx.db, ctx.now(), purpose);
  const os = /Windows/i.test(req.headers['user-agent'] ?? '') ? 'windows' : 'unix';
  answer(res, ctx, 200, codePage(purpose, code, ctx.cfg.publicOrigin, session.csrf, os));
}

/**
 * Handles the dashboard: pages, sign-in and the POST actions. Returns true if the request was
 * answered. A signed-out page answers 302 to /login and a signed-out action answers 403, both
 * without naming anything that is stored.
 */
export async function handleWeb(req: IncomingMessage, res: ServerResponse, path: string, method: string, ctx: WebCtx): Promise<boolean> {
  if (method === 'POST') {
    // Sign-in is the one action a browser without a session may post. Everything else is refused.
    if (path === '/login') {
      await login(req, res, ctx);
      return true;
    }
    // The waitlist form is the other. With the landing page off it does not exist: the caller's 404.
    if (path === '/waitlist') {
      if (!ctx.cfg.landing) return false;
      await joinWaitlist(req, res, ctx);
      return true;
    }
    // A POST to a path the dashboard does not own is left to the 404, so the cookie is never
    // even looked up on, say, an unknown /api/ path.
    if (!ACTIONS.has(path) && !isPage(path) && !(ctx.cfg.explore === true && (TAG_ACTIONS.has(path) || path === '/graph/work'))) return false;
    const session = currentSession(req, ctx);
    if (session === null) {
      forbiddenPage(res);
      return true;
    }
    const form = new URLSearchParams((await ctx.readBody()).toString('utf8'));
    if (!actionAllowed(req, form, session, ctx.cfg)) {
      forbiddenPage(res);
      return true;
    }
    if (path === '/logout') {
      logout(res, session, ctx);
      return true;
    }
    if (path === '/sign-ins/disconnect') {
      disconnect(res, form, session, ctx);
      return true;
    }
    if (path === '/sign-ins/mark') {
      mark(res, form, session, ctx);
      return true;
    }
    if (path === '/sign-ins/code') {
      issueCode(req, res, form, session, ctx);
      return true;
    }
    if (path === '/sign-ins/rename') {
      rename(res, form, session, ctx);
      return true;
    }
    if (ctx.cfg.explore === true && path === '/projects/merge') {
      merge(res, form, session, ctx);
      return true;
    }
    if (ctx.cfg.explore === true && path === '/projects/separate') {
      separate(res, form, session, ctx);
      return true;
    }
    if (path === '/graph/work') {
      setWorkProjects(ctx.db, form.getAll('key'));
      redirectTo(res, '/graph');
      return true;
    }
    if (TAG_ACTIONS.has(path)) {
      changeTag(res, path.slice(TAG_PREFIX.length), form, session, ctx);
      return true;
    }
    return false;
  }

  if (method !== 'GET' && method !== 'HEAD') return false;

  // Counts each HTML page once it is sent. The session's random CSRF value is filled in below for
  // signed-in pages; only its hash leaves the server.
  let viewer: string | null = null;
  if (method === 'GET' && ctx.cfg.pageview && (path === '/login' || isDashboardPage(path, ctx.cfg))) {
    const capture = ctx.cfg.pageview;
    res.once('finish', () => capture(req, res.statusCode, String(res.getHeader('Content-Type') ?? ''), viewer));
  }

  if (path === '/robots.txt') {
    const text = robotsTxt(ctx.cfg.landing);
    res.writeHead(200, { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
    res.end(method === 'HEAD' ? undefined : text);
    return true;
  }

  // The privacy page exists while the landing page does: that is when strangers can reach the hub.
  if (path === '/privacy' && ctx.cfg.landing) {
    sendDocument(res, 200, privacyPage({ contact: ctx.cfg.privacyContact ?? null, analytics: ctx.cfg.pageview !== undefined }));
    return true;
  }

  // The sign-in page and the two assets are the only GETs that need no session.
  if (path === '/login') {
    signInPage(res, { wrongCode: false, blocked: false, landing: ctx.cfg.landing });
    return true;
  }
  if (isAsset(path)) {
    serveAsset(req, res, path);
    return true;
  }
  if (!isDashboardPage(path, ctx.cfg)) return false;

  const session = currentSession(req, ctx);
  if (session === null && path === '/' && ctx.cfg.landing) {
    sendDocument(res, 200, landingPage(undefined, ctx.cfg.publicOrigin));
    return true;
  }
  if (session === null) {
    redirectTo(res, '/login');
    return true;
  }
  viewer = session.csrf;
  const explore = ctx.cfg.explore === true;
  const send = (status: number, html: string): void => sendDocument(res, status, explore ? atTopOfContent(withHomeNav(html), SEARCH_BAR) : html);
  // The query string is not part of `path`, so filters and page numbers are read here.
  const params = new URL(req.url ?? '/', 'http://local').searchParams;
  if (path === '/' && explore) {
    // The page has the search box itself, larger.
    sendDocument(res, 200, homePage(ctx.db, ctx.cfg, ctx.now(), session.csrf));
    return true;
  }
  if (path === '/' || path === '/sync') {
    // The Feed takes the same filters as the Activity page; it ignores the page number.
    send(200, overviewPage(ctx.db, ctx.cfg, ctx.now(), session.csrf, { ...parseActivityQuery(params), page: 1 }, path));
    return true;
  }
  if (path === '/loose-ends') {
    send(200, looseEndsPage(ctx.db, session.csrf));
    return true;
  }
  if (path === '/activity') {
    send(200, activityPage(ctx.db, parseActivityQuery(params), session.csrf));
    return true;
  }
  if (path === '/projects') {
    send(200, projectsPage(ctx.db, session.csrf, ctx.now(), explore));
    return true;
  }
  if (path === '/computers') {
    send(200, computersPage(ctx.db, session.csrf, ctx.now()));
    return true;
  }
  if (path === '/waitlist') {
    send(200, waitlistPage(ctx.db, session.csrf));
    return true;
  }
  if (path === '/sign-ins') {
    send(200, signInsPage(ctx.db, session.csrf, session.id, ctx.cfg.publicOrigin));
    return true;
  }
  // Every page below shows tags or links to them; new summaries are read for theirs here.
  if (explore) refreshTags(ctx.db);
  if (path === '/tags') {
    send(200, tagsPage(ctx.db, session.csrf));
    return true;
  }
  if (path === '/graph') {
    send(200, graphPage(ctx.db, params.get('work') === 'hide', session.csrf));
    return true;
  }
  if (path.startsWith(TAG_PREFIX)) {
    const id = parseTagId(path.slice(TAG_PREFIX.length));
    const tag = shownTag(ctx.db, id);
    if (tag === null) send(404, tagNotFoundPage(session.csrf));
    // A tag shown as another leads there.
    else if (tag.id !== id) redirectTo(res, `${TAG_PREFIX}${tag.id}`);
    else send(200, tagPage(ctx.db, tag, session.csrf));
    return true;
  }
  if (path === '/search') {
    // The page has the search box itself, filled in and with its filters.
    sendDocument(res, 200, withHomeNav(searchPage(ctx.db, parseSearchQuery(params), session.csrf, ctx.now())));
    return true;
  }
  if (path.startsWith(SESSION_PREFIX)) {
    const id = segmentAfter(SESSION_PREFIX, path);
    const html = id === null ? null : sessionPage(ctx.db, id, parseAt(params), session.csrf);
    if (html === null) send(404, sessionNotFoundPage(session.csrf));
    else send(200, html);
    return true;
  }
  if (path.startsWith(PROJECT_PREFIX)) {
    const key = segmentAfter(PROJECT_PREFIX, path);
    if (explore && key !== null) {
      const address = projectAddress(ctx.db, key);
      // An older name leads to the project it is shown under.
      if (address !== null && address !== key) redirectTo(res, `${PROJECT_PREFIX}${encodeURIComponent(address)}`);
      else if (address === null) send(404, projectNotFoundPage(session.csrf));
      else {
        const page = parseDecisions(params);
        send(200, page === null ? projectHomePage(ctx.db, key, session.csrf) : decisionsPage(ctx.db, key, page, session.csrf));
      }
      return true;
    }
    const html = key === null ? null : projectPage(ctx.db, key, session.csrf);
    if (html === null) send(404, projectNotFoundPage(session.csrf));
    else send(200, html);
    return true;
  }
  return false;
}
