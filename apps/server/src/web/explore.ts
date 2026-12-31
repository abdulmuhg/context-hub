import type { DigestBody } from '@context-hub/core';
import { browse, MARK_END, MARK_START, type BrowseHit, type BrowseType } from '../browse.js';
import type { Db } from '../db.js';
import { listMergedProjects, mergedInto, projectFamily } from '../project-merges.js';
import { documentPath, getSessionDigest, getSessionPage, projectName, splitPublicId } from '../store.js';
import { escapeHtml, pageShell } from './html.js';
import { projectHref, sessionHref, sessionName, sourceName, tagHref } from './links.js';
import { renderMarkdown } from './markdown.js';
import { projectOptions, timeTag } from './pages.js';
import { smallGraph } from './graph.js';
import { parseTagId, sessionTagsCard, shownTag } from './tags.js';

const PAGE_SIZE = 20;
const LAST_PAGE = 10;
const QUERY_MAX = 200;
/** How many messages before the asked one a session opens with, for context. */
const LEAD_IN = 3;
/** How far "Earlier messages" steps back. */
const STEP_BACK = 40;

const TYPES: ReadonlyArray<[BrowseType, string]> = [
  ['session', 'Sessions'],
  ['note', 'Notes'],
  ['doc', 'Documents'],
];
const PERIODS: ReadonlyArray<[number, string]> = [
  [7, 'Last 7 days'],
  [30, 'Last 30 days'],
  [365, 'Last year'],
];
const FIELD =
  `<label class="sr" for="hub-search">Search the hub</label>` +
  `<input type="search" id="hub-search" name="q" maxlength="${QUERY_MAX}" placeholder="Search sessions, notes and documents" autocomplete="off"`;

/** The search box above every page. */
export const SEARCH_BAR = `<form method="get" action="/search" class="searchbar" role="search">${FIELD}><button type="submit">Search</button></form>`;

export interface SearchQuery {
  query: string;
  /** A project key. The page drops one that nothing is stored under. */
  project: string | null;
  type: BrowseType | null;
  days: number | null;
  /** A tag's id. The page drops one that does not exist. */
  tag: number | null;
  page: number;
}

/** Reads the search page's address leniently: a bad value is the default, never an error. */
export function parseSearchQuery(params: URLSearchParams): SearchQuery {
  const page = params.get('page') ?? '';
  return {
    query: (params.get('q') ?? '').trim().slice(0, QUERY_MAX),
    project: params.get('project') || null,
    type: TYPES.find(([t]) => t === params.get('type'))?.[0] ?? null,
    days: PERIODS.find(([d]) => String(d) === params.get('days'))?.[0] ?? null,
    tag: parseTagId(params.get('tag')),
    page: /^[1-9]\d{0,2}$/.test(page) ? Math.min(LAST_PAGE, Number(page)) : 1,
  };
}

function searchHref(q: SearchQuery, page: number): string {
  const p = new URLSearchParams();
  if (q.query !== '') p.set('q', q.query);
  if (q.project !== null) p.set('project', q.project);
  if (q.type !== null) p.set('type', q.type);
  if (q.days !== null) p.set('days', String(q.days));
  if (q.tag !== null) p.set('tag', String(q.tag));
  if (page > 1) p.set('page', String(page));
  return escapeHtml(`/search?${p.toString()}`);
}

const select = (id: string, label: string, options: string): string =>
  `<label class="sr" for="${id}">${label}</label><select id="${id}" name="${id}">${options}</select>`;
const option = (value: string, label: string, selected: boolean): string => `<option value="${value}"${selected ? ' selected' : ''}>${label}</option>`;

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Escapes a snippet, then turns each complete pair of match markers into a `<mark>`. */
function marked(snippet: string): string {
  return escapeHtml(snippet)
    .replace(new RegExp(`${MARK_START}([^${MARK_START}${MARK_END}]*)${MARK_END}`, 'g'), '<mark>$1</mark>')
    .replace(new RegExp(`[${MARK_START}${MARK_END}]`, 'g'), '');
}

/** `node` is the project the small graph lights up with it. */
export function hitItem(h: BrowseHit, node: string | null = null): string {
  const name = clip(sessionName(h.title, h.goal), 160);
  const text = h.snippet !== null ? marked(h.snippet) : h.goal !== null && h.goal !== name ? escapeHtml(clip(h.goal, 240)) : '';
  return (
    `<li class="hit"${node === null ? '' : ` data-node="p:${escapeHtml(node)}"`}><a class="hit-name" href="${sessionHref(h.session_id, h.seq)}">${escapeHtml(name)}</a>` +
    (text === '' ? '' : `<p class="hit-text">${text}</p>`) +
    `<p class="hit-meta"><span class="tag">${escapeHtml(sourceName(h.source))}</span>` +
    `<a href="${projectHref(h.project)}">${escapeHtml(projectName(h.project))}</a>` +
    (h.is_subagent ? ` &middot; helper session` : '') +
    (h.last_activity_at === null ? '' : ` &middot; ${timeTag(h.last_activity_at, 'when')}`) +
    `</p></li>`
  );
}

/** Search for the owner, without an assistant. With no words it lists what the filters cover, newest first. */
export function searchPage(db: Db, asked: SearchQuery, csrf: string, now: string): string {
  const keys = listMergedProjects(db).map((p) => p.key);
  // An older name asks for the project it is shown under, which holds both.
  const wanted = asked.project === null ? null : (mergedInto(db).get(asked.project) ?? asked.project);
  const tag = shownTag(db, asked.tag);
  const q = { ...asked, project: wanted !== null && keys.includes(wanted) ? wanted : null, tag: tag?.id ?? null };
  const { hits, more } = browse(db, {
    query: q.query,
    ...(q.project === null ? {} : { projectIds: projectFamily(db, q.project).map((m) => m.id) }),
    ...(q.tag === null ? {} : { tagId: q.tag }),
    ...(q.type === null ? {} : { type: q.type }),
    ...(q.days === null ? {} : { since: new Date(Date.parse(now) - q.days * 86_400_000).toISOString().slice(0, 10) }),
    offset: (q.page - 1) * PAGE_SIZE,
    limit: PAGE_SIZE,
  });

  const form =
    `<form method="get" action="/search" class="searchbar" role="search" data-autosubmit>${FIELD} value="${escapeHtml(q.query)}"><button type="submit">Search</button>` +
    `<div class="search-filters">` +
    `<label class="sr" for="project">Project</label><select id="project" name="project" data-picker>${projectOptions(keys, q.project)}</select>` +
    select('type', 'Type', option('', 'Any type', q.type === null) + TYPES.map(([t, label]) => option(t, label, t === q.type)).join('')) +
    select('days', 'Date', option('', 'Any time', q.days === null) + PERIODS.map(([d, label]) => option(String(d), label, d === q.days)).join('')) +
    `</div>${tag === null ? '' : `<input type="hidden" name="tag" value="${tag.id}"><p class="tag-filter">With the tag <a class="tag" href="${tagHref(tag.id)}">${escapeHtml(tag.label)}</a> <a href="${searchHref({ ...q, tag: null }, 1)}">Clear</a></p>`}</form>`;

  const exact = hits.filter((h) => h.all_words);
  const loose = hits.filter((h) => !h.all_words);
  const merged = mergedInto(db);
  const shownAs = (h: BrowseHit): string => merged.get(h.project) ?? h.project;
  const list = (items: BrowseHit[]): string => (items.length === 0 ? '' : `<ul class="hits">${items.map((h) => hitItem(h, shownAs(h))).join('')}</ul>`);
  const results =
    hits.length === 0
      ? `<p class="empty muted">${q.query === '' ? 'Nothing here yet.' : 'Nothing found. Try fewer words, or clear a filter.'}</p>`
      : (q.query === '' ? `<h2>Newest first</h2>` : '') +
        list(exact) +
        (loose.length === 0 ? '' : `<h2 class="hits-loose">${exact.length === 0 && q.page === 1 ? 'Nothing has every word. ' : ''}These have some of the words</h2>${list(loose)}`);
  // The projects these results are from, and what links them.
  const graph = smallGraph(db, q.project !== null ? [q.project] : hits.map(shownAs));
  const links = [
    q.page > 1 ? `<a href="${searchHref(q, q.page - 1)}">Previous</a>` : '',
    more && q.page < LAST_PAGE ? `<a href="${searchHref(q, q.page + 1)}">More results</a>` : '',
  ].join('');
  return pageShell({
    title: 'Search',
    active: 'search',
    csrf,
    body: `<h1 class="sr">Search</h1>${form}${graph === '' ? '' : '<div class="results">'}<section class="card">${results}</section>${graph === '' ? '' : `<aside class="card">${graph}</aside></div>`}${links === '' ? '' : `<nav class="pager" aria-label="Pages">${links}</nav>`}`,
  });
}

/** A digest as sections, each line linked to the message that supports it. */
function digestCard(sessionId: string, body: DigestBody): string {
  const at = (seq: number | null): string => (seq === null ? '' : ` <a class="cite" href="${sessionHref(sessionId, seq)}">see message</a>`);
  const section = (title: string, items: string[]): string => (items.length === 0 ? '' : `<h2>${title}</h2><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`);
  const folded = (title: string, items: string[]): string =>
    items.length === 0 ? '' : `<details class="fold"><summary>${title} (${items.length})</summary><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul></details>`;
  return (
    `<section class="card digest"><p class="lead">${escapeHtml(body.goal)}</p>` +
    section(
      'Decisions',
      body.decisions.map((d) => `${escapeHtml(d.what)}<span class="why">Because ${escapeHtml(d.why)}</span>${at(d.seq)}`),
    ) +
    section(
      'Open at the end of this session',
      body.open_items.map((o) => `${escapeHtml(o.text)}${at(o.seq)}`),
    ) +
    folded(
      'What was done',
      body.done.map((d) => `${escapeHtml(d.text)}${at(d.seq)}`),
    ) +
    folded(
      'Files and links',
      body.key_refs.map((r) => (/^https?:\/\/\S+$/i.test(r) ? `<a href="${escapeHtml(r)}" rel="noopener noreferrer">${escapeHtml(r)}</a>` : `<code>${escapeHtml(r)}</code>`)),
    ) +
    `</section>`
  );
}

type StoredMessage = NonNullable<ReturnType<typeof getSessionPage>>['messages'][number];

function messageItem(m: StoredMessage): string {
  if (m.kind === 'tool_call') {
    return (
      `<li class="msg tool" id="m${m.seq}"><details><summary><b>${escapeHtml(m.tool_name)}</b> <span class="muted">${escapeHtml(clip(m.tool_input, 120))}</span>` +
      `${m.tool_status === 'error' ? ' <span class="bad">failed</span>' : ''}</summary>` +
      `<pre>${escapeHtml(m.tool_input)}</pre>${m.tool_result === '' ? '' : `<pre>${escapeHtml(m.tool_result)}</pre>`}</details></li>`
    );
  }
  const you = m.role === 'user';
  return (
    `<li class="msg ${you ? 'you' : 'assistant'}" id="m${m.seq}"><p class="msg-who">${you ? 'You' : 'Assistant'}${m.ts === null ? '' : ` &middot; ${timeTag(m.ts, 'when')}`}</p>` +
    // What the owner typed is shown as typed; an answer is Markdown.
    `${you ? `<div class="plain">${escapeHtml(m.text)}</div>` : `<div class="prose">${renderMarkdown(m.text, { document: true })}</div>`}</li>`
  );
}

/** Reads `?at=`: the message to open the conversation at. Anything but plain digits is the start. */
export function parseAt(params: URLSearchParams): number {
  const raw = params.get('at') ?? '';
  return /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
}

/** One stored session, note or document, to read whole. Null when nothing has that id, which the caller answers 404. */
export function sessionPage(db: Db, sessionId: string, at: number, csrf: string): string | null {
  const ref = splitPublicId(sessionId);
  if (ref === null) return null;
  const from = Math.max(0, at - LEAD_IN);
  const page = getSessionPage(db, ref.source, ref.id, from);
  if (page === null) return null;
  const { session, messages } = page;
  const digest = getSessionDigest(db, ref.source, ref.id);
  const goal = digest?.body?.goal ?? null;
  const written = ref.source === 'note' || ref.source === 'doc';
  const name = clip(sessionName(session.title, goal), 160);

  const meta =
    `<p class="intro"><span class="tag">${escapeHtml(sourceName(session.source))}</span><a href="${projectHref(session.project)}">${escapeHtml(projectName(session.project))}</a>` +
    (session.last_activity_at === null ? '' : ` &middot; ${timeTag(session.last_activity_at, 'inline')}`) +
    (ref.source === 'doc' ? ` &middot; <span class="mono">${escapeHtml(documentPath(ref.id))}</span>` : '') +
    (session.git_branch === null ? '' : ` &middot; <span class="mono">${escapeHtml(session.git_branch)}</span>`) +
    `</p>`;

  const last = messages[messages.length - 1];
  const links = [
    from > 0 ? `<a href="${sessionHref(sessionId)}">${written ? 'From the start' : 'Start'}</a>` : '',
    from > 0 && !written ? `<a href="/sessions/${escapeHtml(encodeURIComponent(sessionId))}?at=${Math.max(0, from - STEP_BACK + LEAD_IN)}">Earlier messages</a>` : '',
    // `at` opens LEAD_IN messages early, so the next page starts exactly where this one ends.
    page.next_seq === null ? '' : `<a href="/sessions/${escapeHtml(encodeURIComponent(sessionId))}?at=${page.next_seq + LEAD_IN}">${written ? 'Next part' : 'Later messages'}</a>`,
  ].join('');
  const pager = links === '' ? '' : `<nav class="pager" aria-label="Conversation pages">${links}</nav>`;

  // A note or document is one text, stored as one or more messages: it reads as one page.
  const content = written
    ? `<article class="card prose">${renderMarkdown(messages.map((m) => (m.kind === 'text' ? m.text : '')).join('\n\n'), { document: true })}</article>`
    : `<section class="card"><div class="feed-head"><h2>Conversation</h2>` +
      (last === undefined ? '' : `<span class="muted">Messages ${messages[0]!.seq + 1} to ${last.seq + 1} of ${session.message_count}</span>`) +
      `</div>${messages.length === 0 ? `<p class="muted">No messages here.</p>` : `<ol class="msgs">${messages.map(messageItem).join('')}</ol>`}</section>`;
  const summary = written ? '' : digest?.body ? digestCard(sessionId, digest.body) : `<section class="card"><p class="muted">No summary yet.</p></section>`;

  return pageShell({
    title: name,
    active: 'projects',
    csrf,
    body: `<h1>${escapeHtml(name)}</h1>${meta}${summary}${digest === null ? '' : sessionTagsCard(db, digest.session_id)}${from > 0 ? pager : ''}${content}${pager}`,
  });
}

/** The 404 for a session id nothing is stored under. */
export function sessionNotFoundPage(csrf: string): string {
  return pageShell({
    title: 'Not found',
    active: 'projects',
    csrf,
    body: `<h1>No such session</h1><p>Nothing is stored under that id. <a href="/search">Search</a></p>`,
  });
}
