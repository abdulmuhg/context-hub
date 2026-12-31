import { activityProjects, countActivity, dailyActivity, listActivity, type Action, type ActivityDay, type ActivityRow, type Direction } from '../activity.js';
import { installLines } from '../client-dist.js';
import type { Db } from '../db.js';
import { listMergedProjects, type MergedProject } from '../project-merges.js';
import type { HubScope } from '../oauth/config.js';
import { GRANT_LABEL_MAX, listGrants, type CodePurpose, type GrantRow } from '../oauth/store.js';
import { getProject, isScratch, listProjects, projectName, projectSessionsByDay, resolveProject, staleProjectKeys } from '../store.js';
import { listTokens } from '../tokens.js';
import { dailySpend, formatUsd } from '../usage.js';
import { computeHealth, listComputers, type ComputerView, type Health, type Problem } from './health.js';
import { escapeHtml, pageShell } from './html.js';
import { countWaitlist, recentWaitlist } from '../waitlist.js';
import { renderMarkdown } from './markdown.js';
import type { WebConfig } from './routes.js';
import { listBrowsers } from './session.js';

/** How many rows a page of the Activity log holds (global constraint). */
export const ACTIVITY_ROWS = 50;

/** How many recent sessions and notes a project page lists. */
const PROJECT_SESSIONS = 10;

/**
 * A stored time as a `<time>` element with UTC text; app.js rewrites the text to the browser's
 * local time and "x ago". A value we cannot read is shown as plain escaped text.
 */
export function timeTag(iso: string, mode: TimeMode = 'stack'): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return `<span class="mono">${escapeHtml(iso)}</span>`;
  const s = d.toISOString();
  const form = mode === 'stack' ? '' : ` data-time="${mode}"`;
  return `<time datetime="${escapeHtml(s)}"${form}>${s.slice(0, 10)} ${s.slice(11, 16)} UTC</time>`;
}

/**
 * How app.js writes a time: `stack` (table cells: short time with "x ago" below), `inline`
 * (short time · x ago, inside a sentence), `when` (short time only), `ago` (x ago only),
 * `clock` (the time of day only, under a day heading).
 */
export type TimeMode = 'stack' | 'inline' | 'when' | 'ago' | 'clock';

/** A line's escaped text, then its time where it has one. */
const timed = (p: { text: string; at?: string }): string =>
  `${escapeHtml(p.text)}${p.at === undefined ? '' : ` <span class="muted">${timeTag(p.at, 'inline')}</span>`}`;

/** One problem or notice, with its detail lines nested under it. */
const line = (p: Problem, suffix = ''): string =>
  `<li>${timed(p)}${suffix}${p.details === undefined ? '' : `<ul>${p.details.map((d) => `<li>${timed(d)}</li>`).join('')}</ul>`}</li>`;

/**
 * A problem or away line folded to its title and how long ago, with its full text, detail lines and fix link
 * under it. A line with no title is short already and is drawn whole.
 */
const issue = (p: Problem, fix = '', when = true): string => {
  if (p.title === undefined) return line(p, fix);
  const ago = when && p.at !== undefined ? ` <span class="muted">${timeTag(p.at, 'ago')}</span>` : '';
  const details = p.details === undefined ? '' : `<ul>${p.details.map((d) => `<li>${timed(d)}</li>`).join('')}</ul>`;
  return (
    `<li><details class="issue"><summary><span class="issue-title">${escapeHtml(p.title)}</span>${ago}</summary>` +
    `<div class="issue-body"><p>${timed(p)}${fix}</p>${details}</div></details></li>`
  );
};

/** Sync, backup and what the hub holds, as quiet lines in the side panel. A dot turns red when its part has a problem. */
function statusPanel(h: Health): string {
  const sync = h.cards.lastSync;
  const backup = h.cards.lastBackup;
  const tone = (none: boolean, prefix: string): string =>
    none ? '' : h.problems.some((p) => p.kind.startsWith(prefix)) ? ' bad' : ' ok';
  const offsite =
    backup === null || !backup.offsite_configured ? '' : backup.offsite_ok === true ? ' &middot; off-site' : ' &middot; not off-site';
  const row = (name: string, value: string, dot: string): string =>
    `<li><span class="dot${dot}" aria-hidden="true"></span><span class="name">${name}</span><span class="muted">${value}</span></li>`;
  const { sessions, projects } = h.cards;
  return (
    `<section class="card panel"><h2>Status</h2><ul class="mini">` +
    row('Sync', sync === null ? 'not yet' : timeTag(sync.finishedAt, 'ago'), tone(sync === null, 'sync-')) +
    row('Backup', backup === null ? 'not yet' : `${timeTag(backup.finished_at, 'ago')}${offsite}`, tone(backup === null, 'backup-')) +
    row('Stored', `${sessions} session${sessions === 1 ? '' : 's'} &middot; ${projects} project${projects === 1 ? '' : 's'}`, '') +
    `</ul></section>`
  );
}

const DIRECTION: Record<Direction, string> = { in: 'saved in', out: 'read out' };

/** The feed's arrows: into the hub (saved) and out of it (read). */
const ARROW: Record<Direction, string> = {
  in: 'M12 3v12m0 0-5-5m5 5 5-5M5 21h14',
  out: 'M12 21V9m0 0-5 5m5-5 5 5M5 3h14',
};

/**
 * The What column: a plain name for every stored action, so no tool name reaches the page.
 * `upload` is the exception: its text counts the sessions in the row (see `collapse`).
 */
const WHAT: Record<Action, string> = {
  upload: 'session',
  delete: 'deleted',
  note: 'note',
  sync: 'sync',
  list_projects: 'project list',
  get_project: 'read page',
  search: 'search',
  get_session: 'read session',
};

/** How the By column names what started a computer's run (core TRIGGERS). */
const TRIGGER_LABEL: Record<string, string> = {
  terminal: 'terminal',
  slash: '/hub-sync',
  auto: 'auto sync',
  other: 'no terminal',
};

/** One line of the feed: a row, and how many uploads were folded into it. */
interface ActivityItem {
  row: ActivityRow;
  sessions: number;
  /** The time of the oldest row folded in, which the next row is measured against. */
  oldestAt: string;
}

/** Uploads to one project by one actor, started the same way, less than this apart are one line. */
const COLLAPSE_MS = 2 * 60_000;

/**
 * Folds a run of consecutive `upload` rows for the same project, actor and trigger into one line.
 * Rows arrive newest first, so each is measured against the oldest one folded in so far;
 * a different project, actor or action, or a longer gap, starts a new line. Only the rows
 * on the page being rendered are folded, never across a page boundary.
 */
function collapse(rows: ActivityRow[]): ActivityItem[] {
  const out: ActivityItem[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    const gap = last === undefined ? NaN : Date.parse(last.oldestAt) - Date.parse(row.at);
    if (
      last !== undefined &&
      row.action === 'upload' &&
      last.row.action === 'upload' &&
      last.row.projectKey === row.projectKey &&
      last.row.actor === row.actor &&
      (last.row.trigger ?? null) === (row.trigger ?? null) &&
      gap >= 0 &&
      gap <= COLLAPSE_MS
    ) {
      last.sessions += 1;
      last.oldestAt = row.at;
      continue;
    }
    out.push({ row, sessions: 1, oldestAt: row.at });
  }
  return out;
}

/** A project's name linking to its page, or a dash for an event that names none. */
const projectLink = (key: string | null): string =>
  key === null
    ? '<span class="muted">—</span>'
    : `<a href="/projects/${escapeHtml(encodeURIComponent(key))}" title="${escapeHtml(key)}">${escapeHtml(projectName(key))}</a>`;

/** Reads that look across every project when no project was named. */
const ACROSS_ALL: ReadonlySet<Action> = new Set<Action>(['search', 'list_projects']);

const ALL_PROJECTS = '<span class="muted">All projects</span>';

/** The project cell of a row: a search or project list that named no project covered all of them. */
const rowProject = (r: ActivityRow): string =>
  r.projectKey === null && ACROSS_ALL.has(r.action) ? ALL_PROJECTS : projectLink(r.projectKey);

/**
 * One feed line, shared by the Feed and the Activity page so both read alike: the time, an arrow
 * for the direction (green into the hub, blue out of it), what happened, the project and who did it.
 * Uploads folded together read "3 sessions" with the newest title beside it.
 */
function feedRow(item: ActivityItem): string {
  const r = item.row;
  const label =
    r.action === 'upload' ? `${item.sessions} session${item.sessions === 1 ? '' : 's'}` : (WHAT[r.action] ?? r.action);
  const text =
    r.detail === null
      ? ''
      : r.action === 'upload' && item.sessions > 1
        ? ` <span class="muted">latest: ${escapeHtml(r.detail)}</span>`
        : ` <span class="muted">${escapeHtml(r.detail)}</span>`;
  // What started the computer's run, beside its name; rows from reads and older collectors have none.
  const how = r.trigger ? (TRIGGER_LABEL[r.trigger] ?? r.trigger) : null;
  const by = `${escapeHtml(r.actor)}${how === null ? '' : `<span class="sub">${escapeHtml(how)}</span>`}`;
  return (
    `<li class="feed-row ${r.direction}">` +
    `<span class="feed-time">${timeTag(r.at, 'clock')}</span>` +
    `<span class="feed-dir" title="${DIRECTION[r.direction]}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ARROW[r.direction]}"/></svg>` +
    `<span class="sr">${DIRECTION[r.direction]}</span></span>` +
    `<span class="feed-what"><b>${escapeHtml(label)}</b>${text}</span>` +
    `<span class="feed-project">${rowProject(r)}</span>` +
    `<span class="feed-by">${by}</span></li>`
  );
}

/** A day heading in UTC; app.js rewrites the headings to the browser's own days (Today, Yesterday). */
const dayHeading = (day: string): string => `<li class="feed-day" data-day="${escapeHtml(day)}">${escapeHtml(day)}</li>`;

/** Lookups by one app at least this many in a row become one line that opens to show them. */
const BURST_MIN = 3;
/** Lookups less than this apart belong to the same burst. */
const BURST_MS = 5 * 60_000;

/** A feed line: one item, or a burst of lookups by the same app folded into one line. */
type FeedLine = { item: ActivityItem } | { burst: ActivityItem[] };

/**
 * Folds runs of reads (searches, pages and sessions read) by the same actor, each less than
 * BURST_MS from the one before, into one line. A save, a different actor or a longer gap ends a
 * run, and a run shorter than BURST_MIN stays as separate lines.
 */
function bursts(items: ActivityItem[]): FeedLine[] {
  const out: FeedLine[] = [];
  let run: ActivityItem[] = [];
  const flush = (): void => {
    if (run.length >= BURST_MIN) out.push({ burst: run });
    else for (const item of run) out.push({ item });
    run = [];
  };
  for (const item of items) {
    const prev = run[run.length - 1];
    const joins =
      prev !== undefined &&
      item.row.direction === 'out' &&
      item.row.actor === prev.row.actor &&
      Date.parse(prev.oldestAt) - Date.parse(item.row.at) <= BURST_MS;
    if (!joins) flush();
    if (item.row.direction === 'out') run.push(item);
    else out.push({ item });
  }
  flush();
  return out;
}

/** What a burst covered: one project, every project, or several. */
function burstProject(rows: ActivityRow[]): string {
  const keys = new Set(rows.map((r) => r.projectKey).filter((k): k is string => k !== null));
  const anyAll = rows.some((r) => r.projectKey === null);
  if (keys.size === 0) return anyAll ? ALL_PROJECTS : projectLink(null);
  if (keys.size === 1 && !anyAll) return projectLink([...keys][0]!);
  return '<span class="muted">Several projects</span>';
}

/** A burst of lookups: one line with the count and what was searched, opening to the lines themselves. */
function burstLine(items: ActivityItem[]): string {
  const rows = items.map((i) => i.row);
  const newest = rows[0]!;
  const searched = [...new Set(rows.filter((r) => r.action === 'search' && r.detail !== null).map((r) => r.detail!))];
  const shown = searched.slice(0, 3).join(', ') + (searched.length > 3 ? ` and ${searched.length - 3} more` : '');
  const what = `looked up ${rows.length} things`;
  return (
    `<li class="feed-burst"><details><summary class="feed-row out">` +
    `<span class="feed-time">${timeTag(newest.at, 'clock')}</span>` +
    `<span class="feed-dir" title="${DIRECTION.out}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ARROW.out}"/></svg>` +
    `<span class="sr">${DIRECTION.out}</span></span>` +
    `<span class="feed-what"><b>${what}</b>${shown === '' ? '' : ` <span class="muted">${escapeHtml(shown)}</span>`}</span>` +
    `<span class="feed-project">${burstProject(rows)}</span>` +
    `<span class="feed-by">${escapeHtml(newest.actor)}</span></summary>` +
    `<ol class="feed feed-inner">${items.map(feedRow).join('')}</ol></details></li>`
  );
}

function feedList(rows: ActivityRow[]): string {
  if (rows.length === 0) return `<p class="muted empty">Nothing yet.</p>`;
  let day = '';
  let out = '';
  for (const line of bursts(collapse(rows))) {
    const first = 'item' in line ? line.item : line.burst[0]!;
    const d = new Date(first.row.at);
    const thisDay = Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
    if (thisDay !== day) {
      out += dayHeading(thisDay);
      day = thisDay;
    }
    out += 'item' in line ? feedRow(line.item) : burstLine(line.burst);
  }
  return `<ol class="feed" data-feed>${out}</ol>`;
}

/** How many recently active projects the project filter lists first. */
const RECENT_PROJECTS = 5;

/** What tells two projects of the same name apart: the owner in the key, or "local" for a folder-only project. */
function projectHint(key: string): string {
  if (key.startsWith('local:')) return 'local';
  const parts = key.split('/');
  return parts.length > 1 ? parts[parts.length - 2]! : key;
}

/** The options of a project picker: recent ones first, then the rest by name, scratch folders last. */
export function projectOptions(projects: string[], selected: string | null, none = 'Any project'): string {
  const option = (k: string): string => {
    const hint = sameName.has(projectName(k)) ? projectHint(k) : '';
    return (
      `<option value="${escapeHtml(k)}"${hint === '' ? '' : ` data-hint="${escapeHtml(hint)}"`}${k === selected ? ' selected' : ''}>` +
      `${escapeHtml(projectName(k))}${hint === '' ? '' : ` (${escapeHtml(hint)})`}</option>`
    );
  };
  const group = (label: string, keys: string[]): string =>
    keys.length === 0 ? '' : `<optgroup label="${label}">${keys.map(option).join('')}</optgroup>`;
  const named = new Map<string, number>();
  for (const k of projects) named.set(projectName(k), (named.get(projectName(k)) ?? 0) + 1);
  const sameName = new Set([...named].filter(([, n]) => n > 1).map(([name]) => name));
  const scratch = projects.filter(isScratch);
  const kept = projects.filter((k) => !isScratch(k));
  const recent = kept.slice(0, RECENT_PROJECTS);
  const rest = kept.slice(RECENT_PROJECTS).sort((a, b) => projectName(a).localeCompare(projectName(b)));
  return (
    `<option value="">${none}</option>` +
    group('Recent', recent) +
    group('All projects', rest) +
    group('Scratch', scratch)
  );
}

/** The chips and the project picker above a feed. `base` is the page they point at. */
function feedFilters(base: FeedPath | '/activity', q: ActivityQuery, projects: string[]): string {
  const href = (direction: Direction | null): string => {
    const p = new URLSearchParams();
    if (direction !== null) p.set('direction', direction);
    if (q.project !== null) p.set('project', q.project);
    const s = p.toString();
    return s === '' ? base : `${base}?${s}`;
  };
  const chips = ([[null, 'All'], ['in', 'Saved'], ['out', 'Read']] as const)
    .map(([d, label]) => `<a href="${escapeHtml(href(d))}"${d === q.direction ? ' aria-current="page"' : ''}>${label}</a>`)
    .join('');
  return (
    `<div class="feed-filters"><nav class="chips" aria-label="Filter by direction">${chips}</nav>` +
    `<form method="get" action="${base}" class="project-pick" data-autosubmit>` +
    (q.direction === null ? '' : `<input type="hidden" name="direction" value="${q.direction}">`) +
    `<label class="sr" for="feed-project">Project</label><select id="feed-project" name="project" data-picker>${projectOptions(projects, q.project)}</select>` +
    `<button type="submit" class="nojs">Show</button></form></div>`
  );
}

/** Fix-it links for the kinds of problem the dashboard can send the owner somewhere about. */
function fixLink(p: Problem): string {
  if (p.kind === 'pages-behind' && p.ref !== undefined) {
    return ` <a class="fix" href="/projects/${escapeHtml(encodeURIComponent(p.ref))}">Open project</a>`;
  }
  if (p.kind.startsWith('sync-')) return ` <a class="fix" href="/computers">See computers</a>`;
  return '';
}

/** A bar chart drawn with SVG rects, since the page's CSP allows no inline style. */
function bars(values: number[], o: { width: number; height: number; label: string; titles?: string[] }): string {
  const n = values.length;
  const gap = 2;
  const w = (o.width - gap * (n - 1)) / n;
  const max = Math.max(...values, 0);
  const rects = values
    .map((v, i) => {
      const h = max === 0 || v === 0 ? 1 : Math.max(2, Math.round((v / max) * (o.height - 2)));
      const title = o.titles?.[i];
      return (
        `<rect x="${(i * (w + gap)).toFixed(1)}" y="${o.height - h}" width="${w.toFixed(1)}" height="${h}"${v === 0 ? ' class="zero"' : ''}>` +
        (title === undefined ? '' : `<title>${escapeHtml(title)}</title>`) +
        `</rect>`
      );
    })
    .join('');
  return `<svg class="bars" viewBox="0 0 ${o.width} ${o.height}" role="img" aria-label="${escapeHtml(o.label)}">${rects}</svg>`;
}

/** How many days the activity chart covers: all the log keeps. */
const CHART_DAYS = 30;

const shortDay = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Saved (green, below) and read (blue, on top) per day, as stacked SVG bars with the totals above them. */
function activityChart(days: ActivityDay[], project: string | null): string {
  const width = 600;
  const height = 64;
  const gap = 3;
  const w = (width - gap * (days.length - 1)) / days.length;
  const max = Math.max(...days.map((d) => d.saved + d.read), 0);
  const scale = (v: number): number => (max === 0 || v === 0 ? 0 : Math.max(2, Math.round((v / max) * (height - 2))));
  const groups = days
    .map((d, i) => {
      const x = (i * (w + gap)).toFixed(1);
      const saved = scale(d.saved);
      const read = scale(d.read);
      const title = `<title>${escapeHtml(`${shortDay(d.day)}: ${d.saved} saved, ${d.read} read`)}</title>`;
      if (saved + read === 0) return `<g>${title}<rect x="${x}" y="${height - 1}" width="${w.toFixed(1)}" height="1" class="zero"></rect></g>`;
      return (
        `<g>${title}` +
        (saved === 0 ? '' : `<rect x="${x}" y="${height - saved}" width="${w.toFixed(1)}" height="${saved}" class="in"></rect>`) +
        (read === 0 ? '' : `<rect x="${x}" y="${height - saved - read}" width="${w.toFixed(1)}" height="${read}" class="out"></rect>`) +
        `</g>`
      );
    })
    .join('');
  const saved = days.reduce((n, d) => n + d.saved, 0);
  const read = days.reduce((n, d) => n + d.read, 0);
  const scope = project === null ? '' : ` for ${escapeHtml(projectName(project))}`;
  // Each part of a bar is rounded up to at least 2, so a bar can stand a little above the top; the viewBox leaves room.
  return (
    `<div class="chart"><p class="chart-totals"><span class="key in"></span><b>${saved}</b> saved ` +
    `<span class="key out"></span><b>${read}</b> read <span class="muted">in the last ${days.length} days${scope}</span></p>` +
    `<svg class="stack" viewBox="0 -4 ${width} ${height + 4}" preserveAspectRatio="none" role="img" ` +
    `aria-label="Saved and read per day, last ${days.length} days${scope}">${groups}</svg>` +
    `<p class="chart-axis"><span>${escapeHtml(shortDay(days[0]!.day))}</span><span>Today</span></p></div>`
  );
}

const SPEND_DAYS = 14;

function spendPanel(db: Db, h: Health, now: string, limitUsd: number | null): string {
  const { today, month } = h.cards.spend;
  const limit = limitUsd === null ? '' : ` &middot; limit ${formatUsd(Math.round(limitUsd * 1_000_000))} a day`;
  if (month.calls === 0) {
    return `<section class="card panel"><h2>Model spend</h2><p class="muted">No model calls recorded yet${limit}.</p></section>`;
  }
  const days = dailySpend(db, now, SPEND_DAYS);
  const chart = bars(
    days.map((d) => d.micro_usd),
    { width: 280, height: 48, label: `Model spend per day, last ${SPEND_DAYS} days`, titles: days.map((d) => `${d.day}: ${formatUsd(d.micro_usd)}`) },
  );
  return (
    `<section class="card panel"><h2>Model spend, ${SPEND_DAYS} days</h2>${chart}` +
    `<p class="panel-foot"><span class="big">${formatUsd(today.micro_usd)}</span> today &middot; ${formatUsd(month.micro_usd)} in 30 days${limit}</p></section>`
  );
}

/** How a computer's state reads in a few words, and the colour of its dot. */
function computerState(c: ComputerView): { text: string; tone: string } {
  switch (c.quiet) {
    case null:
      return { text: 'on', tone: 'ok' };
    case 'idle':
      return { text: 'on, not syncing', tone: 'warn' };
    case 'off':
    case 'away':
      return { text: 'away', tone: 'warn' };
    case 'marked':
      return { text: 'marked away', tone: '' };
    case 'retired':
      return { text: 'retired', tone: '' };
  }
}

const PANEL_COMPUTERS = 6;

function computersPanel(db: Db, now: string): string {
  const list = listComputers(db, now);
  if (list.length === 0) {
    return `<section class="card panel"><h2>Computers</h2><p class="muted">No computer connected yet. <a href="/computers">Add one</a></p></section>`;
  }
  const rows = list
    .slice(0, PANEL_COMPUTERS)
    .map((c) => {
      const s = computerState(c);
      const heard = c.lastHeard;
      return (
        `<li><span class="dot${s.tone === '' ? '' : ` ${s.tone}`}" aria-hidden="true"></span><span class="name">${escapeHtml(c.label)}</span>` +
        `<span class="muted">${s.text}${heard === null ? '' : ` &middot; ${timeTag(heard, 'ago')}`}</span></li>`
      );
    })
    .join('');
  const more = list.length > PANEL_COMPUTERS ? `All ${list.length} computers` : 'Manage computers';
  return `<section class="card panel"><h2>Computers</h2><ul class="mini">${rows}</ul><p class="panel-foot"><a href="/computers">${more}</a></p></section>`;
}

/** The waitlist as a count in the side panel. Only drawn when the landing page is on. */
function waitlistPanel(db: Db): string {
  const total = countWaitlist(db);
  return (
    `<section class="card panel"><h2>Waitlist</h2>` +
    `<p><span class="big">${total}</span> ${total === 1 ? 'person wants' : 'people want'} to hear when the hosted hub opens.</p>` +
    `<p class="panel-foot"><a href="/waitlist">Open the waitlist</a></p></section>`
  );
}

/** How many feed lines the Feed shows before the link to the full Activity log. */
const FEED_ROWS = 25;

/** Where the Feed lives: it is the home page until EXPLORE=on brings another. */
type FeedPath = '/' | '/sync';

/** The Feed: the latest activity grouped by day, and the side panel. */
export function overviewPage(db: Db, cfg: WebConfig, now: string, csrf: string, q: ActivityQuery = DEFAULT_QUERY, base: FeedPath = '/'): string {
  const health = computeHealth(db, cfg, now);
  const projects = activityProjects(db);
  const query = q.project !== null && !projects.includes(q.project) ? { ...q, project: null } : q;
  const rows = listActivity(db, { ...filterOf(query), limit: FEED_ROWS, offset: 0 });
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const group = (heading: string, items: string[], list = 'issues'): string =>
    items.length === 0 ? '' : `<h3>${heading}</h3><ul class="${list}">${items.join('')}</ul>`;
  const away = health.away.filter((p) => p.kind === 'computer-away').length;
  const counts = [
    health.problems.length === 0 ? '' : plural(health.problems.length, 'problem', 'problems'),
    away === 0 ? '' : `${away} away`,
    health.away.length === away ? '' : `${health.away.length - away} retired`,
    health.notices.length === 0 ? '' : plural(health.notices.length, 'notice', 'notices'),
  ].filter((c) => c !== '');
  // Problems, away computers and refused summaries wait in one box that stays closed until the owner opens it:
  // its red count is the one sign on the page that something is wrong, and most of it fixes itself at the next sync.
  const notifications =
    counts.length === 0
      ? ''
      : `<details class="card panel notifications${health.problems.length === 0 ? '' : ' has-problems'}" id="notifications">` +
        `<summary><h2>Notifications</h2><span class="muted">${counts.join(' &middot; ')}</span></summary>` +
        group('Problems', health.problems.map((p) => issue(p, fixLink(p)))) +
        group('Away computers', health.away.map((p) => issue(p, '', false))) +
        group(
          'Notices',
          health.notices.map((p) => line(p, ` <span class="muted">won't be retried until the session changes</span>`)),
          'notices',
        ) +
        `</details>`;
  const version =
    cfg.imageTag === null
      ? `<p class="footnote">Server started ${timeTag(cfg.startedAt, 'inline')}</p>`
      : `<p class="footnote">Running <code>${escapeHtml(cfg.imageTag)}</code> · started ${timeTag(cfg.startedAt, 'inline')}</p>`;
  const older = activityHref('/activity', query, 1);
  return pageShell({
    title: base === '/' ? 'Feed' : 'Sync',
    active: 'feed',
    csrf,
    body:
      `<h1 class="sr">${base === '/' ? 'Feed' : 'Sync'}</h1>` +
      `<div class="workbench">` +
      `<section class="card feed-card"><div class="feed-head"><h2>Activity</h2>${feedFilters(base, query, projects)}</div>` +
      activityChart(dailyActivity(db, now, CHART_DAYS, query.project ?? undefined), query.project) +
      feedList(rows) +
      `<p class="feed-foot"><a href="${escapeHtml(older)}">See all activity</a></p></section>` +
      `<aside class="rail" aria-label="Health">` +
      notifications +
      computersPanel(db, now) +
      spendPanel(db, health, now, cfg.dailyBudgetUsd) +
      statusPanel(health) +
      (cfg.landing ? waitlistPanel(db) : '') +
      version +
      `</aside></div>`,
  });
}

/** What a feed was asked for. Anything that is not a page, a direction or a project key is ignored. */
export interface ActivityQuery {
  direction: Direction | null;
  /** A project key, or null for every project. A key with no activity is dropped by the page. */
  project: string | null;
  /** 1 or more; a request for a page past the end is clamped to the last one. */
  page: number;
}

const DEFAULT_QUERY: ActivityQuery = { direction: null, project: null, page: 1 };

/**
 * Reads `?direction=`, `?project=` and `?page=` leniently: a bad value is the default, never an
 * error, so no hand-typed address can answer anything but a page. Only plain digits are a page number.
 */
export function parseActivityQuery(params: URLSearchParams): ActivityQuery {
  const direction = params.get('direction');
  const page = params.get('page') ?? '';
  const project = params.get('project') ?? '';
  const n = /^\d+$/.test(page) ? Number(page) : 1;
  return {
    direction: direction === 'in' || direction === 'out' ? direction : null,
    project: project === '' || project.length > 500 ? null : project,
    page: n >= 1 ? n : 1,
  };
}

const filterOf = (q: ActivityQuery): { direction?: Direction; projectKey?: string } => ({
  ...(q.direction === null ? {} : { direction: q.direction }),
  ...(q.project === null ? {} : { projectKey: q.project }),
});

function activityHref(base: string, q: ActivityQuery, page: number): string {
  const p = new URLSearchParams();
  if (q.direction !== null) p.set('direction', q.direction);
  if (q.project !== null) p.set('project', q.project);
  if (page > 1) p.set('page', String(page));
  const s = p.toString();
  return s === '' ? base : `${base}?${s}`;
}

/** The full Activity log (spec 3.3): the same feed with its filters, 50 lines a page and the pager. */
export function activityPage(db: Db, q: ActivityQuery, csrf: string): string {
  const projects = activityProjects(db);
  const query = q.project !== null && !projects.includes(q.project) ? { ...q, project: null } : q;
  const opts = filterOf(query);
  const pages = Math.max(1, Math.ceil(countActivity(db, opts) / ACTIVITY_ROWS));
  const page = Math.min(query.page, pages);
  const rows = listActivity(db, { ...opts, limit: ACTIVITY_ROWS, offset: (page - 1) * ACTIVITY_ROWS });
  const pager =
    pages === 1
      ? ''
      : `<nav class="pager" aria-label="Pages of activity">` +
        (page > 1 ? `<a href="${escapeHtml(activityHref('/activity', query, page - 1))}">Newer</a>` : '') +
        `<span class="muted">Page ${page} of ${pages}</span>` +
        (page < pages ? `<a href="${escapeHtml(activityHref('/activity', query, page + 1))}">Older</a>` : '') +
        `</nav>`;

  return pageShell({
    title: 'Activity',
    active: 'feed',
    csrf,
    body:
      `<div class="page-head"><h1>Activity</h1><p class="intro">What was saved into the hub and read from it, newest first. Kept for 30 days.</p></div>` +
      `<section class="card feed-card"><div class="feed-head">${feedFilters('/activity', query, projects)}</div>${feedList(rows)}</section>` +
      pager,
  });
}

const SPARK_DAYS = 14;

/** The Projects page (spec 3.4): one line per project with its last 14 days, linking to its briefing. */
export function projectsPage(db: Db, csrf: string, now: string, explore = false): string {
  const projects: MergedProject[] = explore ? listMergedProjects(db) : listProjects(db).map((p) => ({ ...p, older: [] }));
  const series = projectSessionsByDay(db, now, SPARK_DAYS);
  const stale = staleProjectKeys(db);
  const empty = new Array<number>(SPARK_DAYS).fill(0);
  const table = (list: MergedProject[]): string =>
    `<div class="table-wrap"><table class="projects"><thead><tr><th>Project</th><th class="spark-col">Last ${SPARK_DAYS} days</th>` +
      `<th class="num">Sessions</th><th class="num">Docs</th><th>Last activity</th></tr></thead><tbody>` +
      list
        .map((p) => {
          const days = [p.key, ...p.older].map((k) => series.get(k) ?? empty).reduce((a, b) => a.map((n, i) => n + b[i]!));
          const recent = days.reduce((a, b) => a + b, 0);
          return (
            `<tr data-filter-text="${escapeHtml(`${p.name} ${p.key} ${p.older.join(' ')} ${p.summary ?? ''}`.toLowerCase())}">` +
            `<td class="name"><a href="/projects/${escapeHtml(encodeURIComponent(p.key))}" title="${escapeHtml(p.key)}">${escapeHtml(p.name)}</a>` +
            (stale.has(p.key) ? ` <span class="flag warn">page out of date</span>` : '') +
            `<span class="sub">${p.summary === null ? 'No summary yet' : escapeHtml(p.summary)}</span></td>` +
            `<td class="spark-col">${bars(days, { width: 98, height: 22, label: `${recent} session${recent === 1 ? '' : 's'} active in the last ${SPARK_DAYS} days` })}</td>` +
            `<td class="num" data-label="Sessions">${p.session_count}</td>` +
            `<td class="num" data-label="Docs">${p.doc_count}</td>` +
            `<td data-label="Last activity">${p.last_activity_at === null ? '' : timeTag(p.last_activity_at, 'ago')}</td></tr>`
          );
        })
        .join('') +
      `</tbody></table></div>`;
  // Scratch folders fold away: nobody named them, and there can be as many as real projects.
  const scratch = explore ? projects.filter((p) => isScratch(p.key)) : [];
  const named = projects.filter((p) => !scratch.includes(p));
  const body =
    projects.length === 0
      ? `<p class="muted">No projects yet.</p>`
      : (named.length === 0 ? '' : table(named)) +
        (scratch.length === 0
          ? ''
          : `<details class="fold scratch"><summary>${scratch.length} scratch folder${scratch.length === 1 ? '' : 's'}</summary>${table(scratch)}</details>`) +
        `<p class="muted filter-none" hidden>No project matches.</p>`;
  const filter =
    projects.length === 0
      ? ''
      : `<div class="toolbar"><label class="sr" for="project-filter">Filter projects</label>` +
        `<input type="search" id="project-filter" class="jsonly" placeholder="Filter projects" data-filter-rows="table.projects" autocomplete="off">` +
        `<span class="muted">Newest activity first</span>${explore ? '<a href="/graph">Graph</a><a href="/tags">Tags</a>' : ''}</div>`;
  return pageShell({
    title: 'Projects',
    active: 'projects',
    csrf,
    body: `<div class="page-head"><h1>Projects</h1></div>${filter}<section class="card">${body}</section>`,
  });
}

/** How a session's or note's summary stands. The statuses are a fixed set, not stored text. */
/** " · by my-pc" or " · by the server" after a summary status. A note is its own summary, so it names no one. */
function writer(s: { digest_status: string; digest_written_by: string | null; digest_model: string | null }): string {
  if (s.digest_written_by !== null) return ` &middot; by ${escapeHtml(s.digest_written_by)}`;
  return s.digest_status === 'ok' && s.digest_model !== 'note' ? ' &middot; by the server' : '';
}

const DIGEST: Record<string, string> = {
  ok: 'ok',
  pending: 'pending',
  failed: 'failed',
  refused: 'refused',
  none: 'covered by its parent',
};

/**
 * One project's briefing (spec 3.4): the state page rendered from its Markdown, then the recent
 * sessions and notes. Returns null when no project has that key, which the caller answers 404.
 */
export function projectPage(db: Db, key: string, csrf: string): string | null {
  const resolved = resolveProject(db, key);
  if (!resolved.ok) return null;
  const view = getProject(db, resolved.id, PROJECT_SESSIONS);

  const state =
    view.state === null
      ? `<section class="card"><p class="muted">No state page yet. One is written after the first summary.</p></section>`
      : `<section class="card"><p class="lead">${escapeHtml(view.state.summary)}</p>` +
        `<div class="state">${renderMarkdown(view.state.body)}</div>` +
        `<p class="footnote card-foot">Written ${timeTag(view.state.updated_at, 'inline')}${
          view.state.stale ? ` &middot; <span class="bad">out of date since a session changed</span>` : ''
        }</p></section>`;

  const recent =
    view.recent.length === 0
      ? `<p class="muted">Nothing yet.</p>`
      : `<div class="table-wrap"><table><thead><tr><th>Title</th><th>Source</th><th>Date</th><th>Summary</th></tr></thead><tbody>` +
        view.recent
          .map(
            (s) =>
              `<tr><td class="name">${escapeHtml(s.title)}<span class="sub mono">${escapeHtml(s.session_id)}</span></td>` +
              `<td><span class="tag">${escapeHtml(s.source)}</span></td>` +
              `<td>${s.last_activity_at === null ? '' : timeTag(s.last_activity_at)}</td>` +
              `<td>${escapeHtml(DIGEST[s.digest_status] ?? s.digest_status)}${writer(s)}</td></tr>`,
          )
          .join('') +
        `</tbody></table></div>`;

  const documents =
    view.document_count === 0
      ? ''
      : `<section class="card"><h2>Documents</h2>` +
        `<div class="table-wrap"><table><thead><tr><th>Path</th><th>Title</th><th>Updated</th></tr></thead><tbody>` +
        view.documents
          .map(
            (d) =>
              `<tr><td class="mono">${escapeHtml(d.path)}</td><td>${escapeHtml(d.title)}</td>` +
              `<td>${d.updated_at === null ? '' : timeTag(d.updated_at)}</td></tr>`,
          )
          .join('') +
        `</tbody></table></div>` +
        (view.document_count > view.documents.length
          ? `<p class="footnote card-foot">The ${view.documents.length} most recently changed of ${view.document_count}.</p>`
          : '') +
        `</section>`;

  return pageShell({
    title: view.name,
    active: 'projects',
    csrf,
    body:
      `<h1>${escapeHtml(view.name)}</h1><p class="intro mono">${escapeHtml(view.key)}</p>` +
      state +
      `<section class="card"><h2>Recent sessions and notes</h2>${recent}</section>` +
      documents +
      `<p class="footnote">Last synced ${timeTag(view.last_synced_at, 'inline')}</p>`,
  });
}

/** What a Claude app is allowed to do, in plain words rather than the stored scope names. */
const PERMISSION: Record<HubScope, string> = {
  'hub.read': 'read',
  'hub.save': 'save notes',
  offline_access: 'stay signed in',
};

/** The kinds of token, named as the PC's `hub` command and an assistant would recognise them. */
const TOKEN_KIND: Record<string, string> = { ingest: 'upload', read: 'read' };

/** A time that may be missing, for a credential that has never been used. */
const maybeTime = (iso: string | null): string => (iso === null ? `<span class="muted">Never</span>` : timeTag(iso));

/** One listed way into the hub. `cells` is trusted HTML the caller has already escaped. */
interface SignInEntry {
  kind: DisconnectKind;
  id: number;
  cells: string[];
  revokedAt: string | null;
  /** Trusted HTML shown before Disconnect while the entry is active. */
  more?: string;
}

/**
 * One group of sign-ins as a table. An active entry gets the Disconnect form, which posts the
 * kind and the id and nothing else; a revoked one is greyed, shows when it was revoked and has
 * no button, because there is nothing left to disconnect.
 */
function signInGroup(title: string, headers: string[], entries: SignInEntry[], csrf: string): string {
  if (entries.length === 0) return `<section class="card"><h2>${title}</h2><p class="muted">None.</p></section>`;
  const row = (e: SignInEntry): string => {
    const action =
      e.revokedAt === null
        ? (e.more ?? '') +
          `<form method="post" action="/sign-ins/disconnect">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
          `<input type="hidden" name="kind" value="${e.kind}">` +
          `<input type="hidden" name="id" value="${e.id}">` +
          `<button type="submit" class="danger">Disconnect</button></form>`
        : `<span class="muted">Disconnected ${timeTag(e.revokedAt, 'inline')}</span>`;
    return (
      `<tr${e.revokedAt === null ? '' : ' class="revoked"'}>` +
      e.cells.map((c, i) => `<td${i === 0 ? ' class="name"' : ''}>${c}</td>`).join('') +
      `<td class="actions">${action}</td></tr>`
    );
  };
  const table = (list: SignInEntry[]): string =>
    `<div class="table-wrap"><table><thead><tr>` +
    headers.map((h) => `<th>${h}</th>`).join('') +
    `<th></th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>`;
  // Active entries are what matter; disconnected ones fold away under a native toggle (no script).
  const active = entries.filter((e) => e.revokedAt === null);
  const revoked = entries.filter((e) => e.revokedAt !== null);
  const folded =
    revoked.length === 0
      ? ''
      : `<details class="revoked-list"><summary>Show ${revoked.length} disconnected</summary>${table(revoked)}</details>`;
  return (
    `<section class="card"><h2>${title}</h2>` +
    (active.length === 0 ? `<p class="muted">Nothing connected.</p>` : table(active)) +
    folded +
    `</section>`
  );
}

const MARK_TAG: Record<'away' | 'retired', string> = { away: 'marked away', retired: 'retired' };

/**
 * The buttons that mark a computer the owner knows is off. Away keeps its waiting pages in one grey line on
 * the Overview; retired hides them. Either holds until the computer's next sync.
 */
function markForm(id: number, mark: 'away' | 'retired' | null, csrf: string): string {
  const buttons =
    mark === null
      ? `<button type="submit" name="mark" value="away">Mark away</button><button type="submit" name="mark" value="retired">Retire</button>`
      : `<button type="submit" name="mark" value="clear">Clear mark</button>`;
  return (
    `<form method="post" action="/sign-ins/mark">` +
    `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
    `<input type="hidden" name="id" value="${id}">${buttons}</form>`
  );
}

/**
 * A Claude app's cell on the Access page: the owner's name for it (which the activity log shows), the app's
 * own name and what it last said it was beneath, and a small form to rename it. A revoked one keeps its name.
 */
function grantName(g: GrantRow, csrf: string): string {
  const shown = escapeHtml(g.label ?? g.clientName);
  const said = [g.label === null ? null : g.clientName, g.clientInfo === null ? null : `says ${g.clientInfo}`].filter((x) => x !== null);
  const sub = said.length === 0 ? '' : `<span class="sub">${escapeHtml(said.join(' · '))}</span>`;
  if (g.revokedAt !== null) return shown + sub;
  return (
    shown +
    sub +
    `<form method="post" action="/sign-ins/rename" class="rename">` +
    `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
    `<input type="hidden" name="id" value="${g.id}">` +
    `<input type="text" name="label" maxlength="${GRANT_LABEL_MAX}" value="${escapeHtml(g.label ?? '')}" placeholder="Name it, e.g. Claude Duet" aria-label="Name for this connection">` +
    `<button type="submit" class="quiet">Save name</button></form>`
  );
}

/**
 * The Access page (spec 3.5, once called Sign-ins): Claude apps, tokens and browsers, each with a Disconnect button.
 * `currentSessionId` is the browser making the request, taken from its cookie, so "this browser"
 * is decided here and never by anything the browser sends.
 */
/**
 * How to add this hub to claude.ai as a connector, with the address to paste and a Copy button.
 * `hubUrl` is the hub's own origin, or null when none is configured, in which case the address
 * is described rather than shown. It opens by itself while no Claude app is connected, and stays
 * folded once one is, so it never crowds the list below it.
 */
export function connectClaudeCard(hubUrl: string | null, open: boolean): string {
  const address =
    hubUrl === null
      ? `<p>The address is this hub's own address followed by <code>/mcp</code>.</p>`
      : `<div class="copyrow"><pre class="copyline">${escapeHtml(`${hubUrl.replace(/\/+$/, '')}/mcp`)}</pre>` +
        `<button type="button" class="copybtn" data-copy="${escapeHtml(`${hubUrl.replace(/\/+$/, '')}/mcp`)}">Copy</button></div>`;
  return (
    `<details class="card connect-claude"${open ? ' open' : ''}><summary><h2>Connect a Claude app</h2></summary>` +
    `<p>Add the hub once in claude.ai and every Claude app on that account can read your briefings, Claude Code included.</p>` +
    `<ol><li>In claude.ai, open Customize, then Connectors, then Add custom connector.</li>` +
    `<li>Paste this address:</li></ol>${address}` +
    `<ol start="3"><li>When it asks for a sign-in code, choose New sign-in code above and enter it.</li></ol></details>`
  );
}

export function signInsPage(db: Db, csrf: string, currentSessionId: number, hubUrl: string | null = null): string {
  const grants = listGrants(db).map(
    (g): SignInEntry => ({
      kind: 'grant',
      id: g.id,
      cells: [
        grantName(g, csrf),
        g.scopes.map((s) => escapeHtml(PERMISSION[s] ?? s)).join(', '),
        timeTag(g.createdAt),
        maybeTime(g.lastUsedAt),
      ],
      revokedAt: g.revokedAt,
    }),
  );
  const tokens = listTokens(db).map(
    (t): SignInEntry => ({
      kind: 'token',
      id: t.id,
      cells: [
        escapeHtml(t.label) + (t.mark === null ? '' : ` <span class="tag">${MARK_TAG[t.mark]}</span>`),
        `<span class="tag">${escapeHtml(TOKEN_KIND[t.scope] ?? t.scope)}</span>`,
        timeTag(t.created_at),
        maybeTime(t.last_used_at),
      ],
      revokedAt: t.revoked_at,
    }),
  );
  const browsers = listBrowsers(db).map(
    (b): SignInEntry => ({
      kind: 'browser',
      id: b.id,
      cells: [timeTag(b.createdAt), timeTag(b.lastUsedAt), b.id === currentSessionId ? `<span class="tag">this browser</span>` : ''],
      revokedAt: b.revokedAt,
    }),
  );
  return pageShell({
    title: 'Access',
    active: 'access',
    csrf,
    body:
      `<div class="page-head"><h1>Access</h1><p class="intro">Every way into the hub. Disconnecting asks once more first. ` +
      `Name a Claude app to have the activity log show that name for what it does. ` +
      `To mark a computer away or retired, use <a href="/computers">Computers</a>.</p></div>` +
      `<form method="post" action="/sign-ins/code" class="actions">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
      `<button type="submit" name="purpose" value="device">Add a computer</button>` +
      `<button type="submit" name="purpose" value="signin">New sign-in code</button></form>` +
      connectClaudeCard(hubUrl, !grants.some((g) => g.revokedAt === null)) +
      signInGroup('Claude apps', ['Client', 'Permissions', 'Signed in', 'Last used'], grants, csrf) +
      signInGroup('Tokens', ['Label', 'Kind', 'Created', 'Last used'], tokens, csrf) +
      signInGroup('Browsers', ['Signed in', 'Last used', 'Which'], browsers, csrf),
  });
}

/**
 * The Computers page: every connected computer with its state and when it was last heard from,
 * and the buttons that mark one away or retired. The same tokens are listed on Access, where
 * they can be disconnected.
 */
export function computersPage(db: Db, csrf: string, now: string): string {
  const list = listComputers(db, now);
  const body =
    list.length === 0
      ? `<p class="muted">No computer is connected yet. Add one with the button above.</p>`
      : `<div class="table-wrap"><table class="computers"><thead><tr><th>Computer</th><th>State</th><th>Last sync</th><th>Last heard</th><th></th></tr></thead><tbody>` +
        list
          .map((c) => {
            const s = computerState(c);
            const heard = c.lastHeard;
            return (
              `<tr><td class="name">${escapeHtml(c.label)}</td>` +
              `<td data-label="State"><span class="state-dot"><span class="dot${s.tone === '' ? '' : ` ${s.tone}`}" aria-hidden="true"></span>${s.text}</span></td>` +
              `<td data-label="Last sync">${c.lastSync === null ? '<span class="muted">Never</span>' : timeTag(c.lastSync, 'ago')}</td>` +
              `<td data-label="Last heard">${heard === null ? '<span class="muted">Never</span>' : timeTag(heard, 'ago')}</td>` +
              `<td class="actions">${markForm(c.id, c.mark, csrf)}</td></tr>`
            );
          })
          .join('') +
        `</tbody></table></div>`;
  return pageShell({
    title: 'Computers',
    active: 'computers',
    csrf,
    body:
      `<div class="page-head"><h1>Computers</h1><p class="intro">The computers that upload sessions. ` +
      `Mark one away or retired when you know it will be off; the mark clears at its next sync.</p></div>` +
      `<form method="post" action="/sign-ins/code" class="actions">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
      `<button type="submit" name="purpose" value="device">Add a computer</button></form>` +
      `<section class="card">${body}</section>`,
  });
}

/** How many waitlist addresses the Waitlist page lists; the rest are a count and a pointer to the admin command. */
const WAITLIST_ROWS = 50;

/** Who asked to hear about the hosted hub, newest first. Only reachable when the landing page is on. */
export function waitlistPage(db: Db, csrf: string): string {
  const total = countWaitlist(db);
  const rows = recentWaitlist(db, WAITLIST_ROWS)
    .map((r) => `<tr><td>${timeTag(r.created_at)}</td><td>${escapeHtml(r.email)}</td></tr>`)
    .join('');
  const more = total > WAITLIST_ROWS ? `Showing the newest ${WAITLIST_ROWS}, and ${total - WAITLIST_ROWS} more. ` : '';
  const body =
    total === 0
      ? `<p class="muted">Nobody has joined yet.</p>`
      : `<p class="muted">${total} ${total === 1 ? 'person wants' : 'people want'} to hear when the hosted hub opens.</p>` +
        `<div class="table-wrap"><table><thead><tr><th>Joined</th><th>Email</th></tr></thead><tbody>${rows}</tbody></table></div>` +
        `<p class="card-foot">${more}On the server, <code>hub-admin waitlist</code> lists everyone and <code>hub-admin waitlist remove &lt;email&gt;</code> removes one.</p>`;
  return pageShell({
    title: 'Waitlist',
    active: 'feed',
    csrf,
    body: `<div class="page-head"><h1>Waitlist</h1></div><section class="card">${body}</section>`,
  });
}

/** One pasteable line with its Copy button; the button copies the data-copy text. */
function lineBlock(heading: string, line: string): string {
  return (
    `<h2 class="line-heading">${heading}</h2>` +
    `<div class="copyrow"><pre class="copyline">${escapeHtml(line)}</pre>` +
    `<button type="button" class="copybtn" data-copy="${escapeHtml(line)}">Copy</button></div>`
  );
}

/** The line for the browser's own OS first, the other one below it. */
function installBlock(lines: { unix: string; windows: string }, os: 'windows' | 'unix'): string {
  const windows = lineBlock('Windows (PowerShell)', lines.windows);
  const unix = lineBlock('macOS / Linux', lines.unix);
  return `<p>Paste one line in a terminal on the new computer:</p>${os === 'windows' ? windows + unix : unix + windows}`;
}

/**
 * The page a new one-time code is shown on, once. `hubUrl` is the hub's own origin, or null when
 * none is configured, in which case the install line is left out.
 */
export function codePage(purpose: CodePurpose, code: string, hubUrl: string | null, csrf: string, os: 'windows' | 'unix' = 'unix'): string {
  const steps =
    purpose === 'device'
      ? (hubUrl === null
          ? `<p>Run <code>hub login --url &lt;this hub's address&gt;</code> on the new computer.</p>` +
            `<p>Enter this code when hub login asks for it.</p>`
          : installBlock(installLines(hubUrl, code), os) + `<p class="muted">Or run <code>hub login</code> and enter this code.</p>`)
      : `<p>Enter it where claude.ai or another browser asks for a sign-in code.</p>`;
  return pageShell({
    title: purpose === 'device' ? 'Add a computer' : 'New sign-in code',
    active: purpose === 'device' ? 'computers' : 'access',
    csrf,
    body:
      `<h1>${purpose === 'device' ? 'Add a computer' : 'New sign-in code'}</h1>` +
      `<section class="card"><p class="code-value">${escapeHtml(code)}</p>` +
      `<p class="muted">Valid for 10 minutes, for one use.</p>${steps}` +
      `<p><a href="${purpose === 'device' ? '/computers' : '/sign-ins'}">Back to ${purpose === 'device' ? 'Computers' : 'Access'}</a></p></section>`,
  });
}

/** The 400 for a code request that names neither kind of code. */
export function codeRefusedPage(csrf: string): string {
  return pageShell({
    title: 'No code',
    active: 'access',
    csrf,
    body: `<h1>No code was made</h1><p>Choose Add a computer or New sign-in code. <a href="/sign-ins">Sign-ins</a></p>`,
  });
}

/** The three things a Disconnect can aim at. */
export type DisconnectKind = 'grant' | 'token' | 'browser';

/** A live sign-in a Disconnect may revoke, with the line its confirmation page names. */
export interface DisconnectTarget {
  kind: DisconnectKind;
  id: number;
  /** Whether this is the browser that posted the form, which Disconnect also signs out. */
  isCurrent: boolean;
  /** Trusted HTML: server-owned wording, with only a client name escaped into it. */
  consequence: string;
}

const UPLOAD_CONSEQUENCE = `Your PC's hub sync will stop working until you create a new upload token on the server.`;
const READ_CONSEQUENCE = 'Assistants using this token (for example Claude Code) will lose access to the hub.';

/**
 * Looks up what a Disconnect aims at and what disconnecting it costs. Everything but the kind and
 * the id is read from the database, so a form claiming a different scope changes no wording. Null
 * for an id that is not a plain number, names nothing, or names something already revoked, which
 * the caller answers with the not-found page rather than revoking anything.
 */
export function findDisconnectTarget(db: Db, kind: string, rawId: string, currentSessionId: number): DisconnectTarget | null {
  // Digits only, then matched against rows already read: an id past a safe integer finds nothing
  // rather than reaching a bind parameter. A narrower `WHERE id = ?` here would need its own guard.
  if (!/^\d+$/.test(rawId)) return null;
  const id = Number(rawId);
  if (kind === 'grant') {
    const grant = listGrants(db).find((g) => g.id === id && g.revokedAt === null);
    if (grant === undefined) return null;
    return { kind, id, isCurrent: false, consequence: `${escapeHtml(grant.label ?? grant.clientName)} will need to sign in again.` };
  }
  if (kind === 'token') {
    const token = listTokens(db).find((t) => t.id === id && t.revoked_at === null);
    if (token === undefined) return null;
    return { kind, id, isCurrent: false, consequence: token.scope === 'ingest' ? UPLOAD_CONSEQUENCE : READ_CONSEQUENCE };
  }
  if (kind === 'browser') {
    const browser = listBrowsers(db).find((b) => b.id === id && b.revokedAt === null);
    if (browser === undefined) return null;
    const isCurrent = id === currentSessionId;
    return {
      kind,
      id,
      isCurrent,
      consequence: isCurrent ? 'This signs this browser out.' : 'That browser will be signed out.',
    };
  }
  return null;
}

/**
 * The first step of a Disconnect: the consequence, a Disconnect button that carries the same
 * fields plus `confirm`, and a Cancel link back. Nothing is revoked until that second post.
 */
export function disconnectConfirmPage(target: DisconnectTarget, csrf: string): string {
  return pageShell({
    title: 'Disconnect',
    active: 'access',
    csrf,
    body:
      `<h1>Disconnect this sign-in?</h1>` +
      `<section class="card"><p>${target.consequence}</p>` +
      `<form method="post" action="/sign-ins/disconnect" class="confirm">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
      `<input type="hidden" name="kind" value="${target.kind}">` +
      `<input type="hidden" name="id" value="${target.id}">` +
      `<input type="hidden" name="confirm" value="yes">` +
      `<button type="submit" class="danger">Disconnect</button>` +
      `<a href="/sign-ins">Cancel</a></form></section>`,
  });
}

/** The 404 for a Disconnect that names no live sign-in. It says nothing about what is stored. */
export function disconnectNotFoundPage(csrf: string): string {
  return pageShell({
    title: 'Not found',
    active: 'access',
    csrf,
    body: `<h1>No such sign-in</h1><p>Nothing was disconnected. <a href="/sign-ins">All sign-ins</a></p>`,
  });
}

/** The 404 for a mark that names no connected computer. It says nothing about what is stored. */
export function markNotFoundPage(csrf: string): string {
  return pageShell({
    title: 'Not found',
    active: 'computers',
    csrf,
    body: `<h1>No such computer</h1><p>Nothing was marked. <a href="/computers">All computers</a></p>`,
  });
}

export function renameNotFoundPage(csrf: string): string {
  return pageShell({
    title: 'Not found',
    active: 'access',
    csrf,
    body: `<h1>No such connection</h1><p>Nothing was renamed. <a href="/sign-ins">Access</a></p>`,
  });
}

/** The 404 for a project key nothing is stored under. It names nothing that is stored. */
export function projectNotFoundPage(csrf: string): string {
  return pageShell({
    title: 'Not found',
    active: 'projects',
    csrf,
    body: `<h1>No such project</h1><p>Nothing is stored under that key. <a href="/projects">All projects</a></p>`,
  });
}
