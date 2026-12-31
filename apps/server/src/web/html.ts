import type { ServerResponse } from 'node:http';
import { drainBody } from '../http.js';
import { assetHref } from './assets.js';

/** Escapes text for HTML bodies and quoted attribute values. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Nothing is loaded from anywhere but this host and data: images.
// No inline script or style is allowed, so the theme switch and the look live in /assets.
export const CSP =
  "default-src 'none'; style-src 'self'; " +
  "script-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** The headers every dashboard answer carries, page or redirect. */
export function securityHeaders(): Record<string, string> {
  return {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    // Not no-referrer: with it, browsers send `Origin: null` on form posts, and the Origin
    // check on sign-in and every action then refuses the owner's own forms. same-origin still
    // sends nothing to other sites.
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
}

/** The head every page shares. The script sits in the head, unblocked by layout, so a stored theme applies before first paint. */
export function head(title: string, extraStyles: string[] = [], extraHead = ''): string {
  return (
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(title)}</title>` +
    // The PNG first, for browsers without SVG icons; the SVG after it, which the others prefer.
    `<link rel="icon" href="/favicon.ico" type="image/png">` +
    `<link rel="icon" href="${assetHref('/favicon.svg')}" type="image/svg+xml">` +
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png">` +
    `<link rel="stylesheet" href="${assetHref('/assets/app.css')}">` +
    extraStyles.map((href) => `<link rel="stylesheet" href="${href}">`).join('') +
    extraHead +
    `<script src="${assetHref('/assets/app.js')}"></script>`
  );
}

// Plain outline icons, drawn with currentColor so they follow the theme. CSS shows the one for
// where a click goes: the moon in light mode, the sun in dark mode.
const ICON_ATTRS = `viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"`;
const MOON = `<svg class="icon-moon" ${ICON_ATTRS}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`;
const SUN =
  `<svg class="icon-sun" ${ICON_ATTRS}><circle cx="12" cy="12" r="4"/>` +
  `<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`;

/** The button that switches between light and dark, as the dashboard header draws it. */
export const THEME_BUTTON = `<button type="button" class="icon-button" data-theme-toggle aria-label="Switch between light and dark theme" title="Switch theme">${MOON}${SUN}</button>`;

/** Writes a finished document with the security headers. */
export function sendDocument(res: ServerResponse, status: number, html: string): void {
  if (res.headersSent) return;
  drainBody(res);
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(res.req.method === 'HEAD' ? undefined : html);
}

/** Wraps page content in the bare document shell (no tabs) and writes it. */
export function sendPage(res: ServerResponse, status: number, title: string, inner: string): void {
  sendDocument(res, status, `<!doctype html><html lang="en"><head>${head(title)}</head><body>${inner}</body></html>`);
}

export type NavKey = 'feed' | 'projects' | 'computers' | 'access';
/** The page a signed-in page belongs to. Search has no entry of its own: its box is on every page. Home has one only with EXPLORE=on. */
export type ActivePage = NavKey | 'home' | 'search';

const icon = (paths: string): string => `<svg ${ICON_ATTRS}>${paths}</svg>`;

interface NavItem {
  key: NavKey | 'home';
  href: string;
  label: string;
  icon: string;
}
const NAV: readonly NavItem[] = [
  { key: 'feed', href: '/', label: 'Feed', icon: icon('<path d="M22 12h-4l-3 8L9 4l-3 8H2"/>') },
  {
    key: 'projects',
    href: '/projects',
    label: 'Projects',
    icon: icon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  },
  {
    key: 'computers',
    href: '/computers',
    label: 'Computers',
    icon: icon('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
  },
  {
    key: 'access',
    href: '/sign-ins',
    label: 'Access',
    icon: icon('<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-4 4 3 3m-5-1 2 2"/>'),
  },
];

// With EXPLORE=on the hub opens on a home page, and the Feed, with the hub's health, is a page of its own.
const [FEED, PROJECTS, ...REST] = NAV as [NavItem, NavItem, ...NavItem[]];
const HOME_NAV: readonly NavItem[] = [
  { key: 'home', href: '/', label: 'Home', icon: icon('<path d="m3 11 9-8 9 8M5 9.5V20h5v-6h4v6h5V9.5"/>') },
  PROJECTS,
  { ...FEED, href: '/sync', label: 'Sync' },
  ...REST,
];

const navLinks = (nav: readonly NavItem[], active: ActivePage): string =>
  `<nav class="nav" aria-label="Pages">` +
  nav
    .map(
      (n) =>
        `<a href="${n.href}" title="${n.label}"${n.key === active ? ' aria-current="page"' : ''}>${n.icon}<span class="nav-label">${n.label}</span></a>`,
    )
    .join('') +
  `</nav>`;

const COLLAPSE_ICON = icon('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M16 10l-2 2 2 2"/>');
const SIDEBAR_TOGGLE = `<button type="button" class="icon-button quiet sidebar-toggle" data-sidebar-toggle aria-label="Collapse sidebar" aria-pressed="false" title="Collapse sidebar">${COLLAPSE_ICON}</button>`;

const SIGN_OUT_ICON = icon('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>');

const CONTENT_START = `<main class="content">`;

/**
 * The signed-in page: a sidebar with the name, the pages, the theme switch and Sign out, then `body`.
 * On wide screens a button collapses it to the icons, and the browser remembers the choice; narrower
 * screens keep only the icons, and on a phone the pages become a bar along the bottom. `body` is
 * trusted HTML the caller has already escaped.
 */
export function pageShell(o: { title: string; active: ActivePage; csrf: string; body: string }): string {
  return (
    `<!doctype html><html lang="en"><head>${head(`${o.title} - context-hub`)}</head><body><div class="shell">` +
    `<header class="sidebar"><a class="brand" href="/"><span class="brand-mark" aria-hidden="true">ch</span><span class="brand-name">context-hub</span></a>` +
    navLinks(o.active === 'home' ? HOME_NAV : NAV, o.active) +
    `<div class="sidebar-foot">${SIDEBAR_TOGGLE}${THEME_BUTTON}` +
    `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(o.csrf)}">` +
    `<button type="submit" class="quiet sign-out" title="Sign out">${SIGN_OUT_ICON}<span class="nav-label">Sign out</span></button></form></div>` +
    `</header>` +
    `${CONTENT_START}${o.body}</main></div></body></html>`
  );
}

/** Gives a finished `pageShell` page the links it has with EXPLORE=on: Home first, and the Feed under Sync. */
export function withHomeNav(page: string): string {
  for (const active of ['search', ...NAV.map((n) => n.key)] as ActivePage[]) {
    const links = navLinks(NAV, active);
    if (page.includes(links)) return page.replace(links, () => navLinks(HOME_NAV, active));
  }
  return page;
}

/** Puts trusted HTML at the top of a finished `pageShell` page. Escaped text can't hold the tag it looks for. */
export function atTopOfContent(page: string, html: string): string {
  const i = page.indexOf(CONTENT_START) + CONTENT_START.length;
  return page.slice(0, i) + html + page.slice(i);
}

/** A 302 to another page. Carries the same headers, and never a body that could leak what was asked for. */
export function redirectTo(res: ServerResponse, location: string): void {
  if (res.headersSent) return;
  drainBody(res);
  res.writeHead(302, { ...securityHeaders(), Location: location, 'Content-Length': 0 });
  res.end();
}

export interface SignInView {
  /** The code just tried was wrong or already used. */
  wrongCode: boolean;
  /** This address has failed too often and is waiting out the block. */
  blocked: boolean;
  /** The landing page is on, so the page links back to it. */
  landing: boolean;
}

/** The only page a signed-out browser is shown. It says nothing about what is stored. */
export function signInPage(res: ServerResponse, v: SignInView): void {
  const note = v.blocked
    ? `<p role="alert">Too many wrong codes. Try again in 15 minutes. Get a new code from one of the places below.</p>`
    : v.wrongCode
      ? `<p role="alert">That code is wrong or has expired.</p>`
      : '';
  sendPage(
    res,
    v.blocked ? 429 : 200,
    'Sign in - context-hub',
    `<main class="signin"><h1>context-hub</h1>
${note}
<form method="post" action="/login" autocomplete="off">
<label for="code">Sign-in code</label>
<p>Enter a one-time code. Each code works once and expires after ten minutes.</p>
<input type="text" id="code" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false">
<button type="submit" class="primary">Sign in</button>
</form>
<details class="signin-help"><summary>Where do I get a code?</summary>
<ul>
<li>On a computer already connected to this hub: <code>hub connect</code></li>
<li>In a browser already signed in: Access, then New sign-in code</li>
<li>On the server, if neither works: <code>docker compose exec context-hub hub-admin connect-code</code></li>
</ul>
<p>Setting up a new hub? <code>hub-admin setup</code> prints your first code.</p>
</details>
${v.landing ? '<p><a href="/">What is context-hub?</a></p>' : ''}</main>`,
  );
}

/**
 * The 404 a browser gets for an address the hub does not have, instead of the API's JSON. It names
 * nothing that is stored and links only to the hub's own front pages.
 */
export function notFoundPage(res: ServerResponse): void {
  sendPage(
    res,
    404,
    'Page not found - context-hub',
    `<main class="signin"><h1>Page not found</h1><p>There is no page at this address.</p><p><a href="/">Go to the hub's home page</a></p></main>`,
  );
}

/** Answers an action that failed its anti-forgery checks, or a POST with no session. */
export function forbiddenPage(res: ServerResponse): void {
  sendPage(res, 403, 'context-hub', `<main><h1>That request was refused</h1><p>Open the dashboard again and retry.</p></main>`);
}
