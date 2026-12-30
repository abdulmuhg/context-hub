import type { Db } from '../db.js';
import { listMergedProjects, mergedInto, projectFamily, type ProjectMember } from '../project-merges.js';
import { familyDocuments, familyLog, familySessions, familyState, lastSynced, type LoggedItem, type ProjectSession } from '../project-view.js';
import { isScratch, projectName, resolveProject } from '../store.js';
import { escapeHtml, pageShell } from './html.js';
import { projectHref, sessionHref, sessionName, sourceName } from './links.js';
import { renderMarkdown } from './markdown.js';
import { projectOptions, timeTag } from './pages.js';
import { projectTagsCard } from './tags.js';

const SESSIONS = 10;
const DOCUMENTS = 20;
/** Open items shown from the sessions themselves, for a project whose briefing has none. */
const LOOSE_OPEN = 10;
/** Decisions folded into the project page, and on one page of the full list. */
const DECISIONS = 10;
const DECISIONS_PAGE = 50;

/** A briefing split at its `## ` headings. `rest` keeps, in order, every section the page has no place of its own for. */
function splitBriefing(body: string): { current: string; open: string; decisions: string; rest: string } {
  const out = { current: '', open: '', decisions: '', rest: '' };
  const place: Record<string, 'current' | 'open' | 'decisions' | null> = {
    'current state': 'current',
    'open items': 'open',
    'recent decisions': 'decisions',
    // The page lists the sessions itself, each one a link.
    'latest sessions': null,
  };
  for (const section of body.split(/\r?\n(?=## )/)) {
    const [, heading = '', text = ''] = /^## ([^\r\n]*)([\s\S]*)$/.exec(section) ?? [];
    const to = place[heading.trim().toLowerCase()];
    if (to === null) continue;
    if (to === undefined) out.rest += `${section}\n`;
    else out[to] += `${text.trim()}\n`;
  }
  return out;
}

const card = (title: string, html: string): string => `<section class="card"><h2>${title}</h2>${html}</section>`;
const prose = (md: string): string => `<div class="state">${renderMarkdown(md)}</div>`;

function loggedItem(i: LoggedItem): string {
  return (
    `<li>${escapeHtml(i.text)}` +
    (i.why === null ? '' : `<span class="why">Because ${escapeHtml(i.why)}</span>`) +
    `<span class="from">${i.at === null ? '' : `${timeTag(i.at, 'when')} &middot; `}<a href="${sessionHref(i.session_id, i.seq)}">${escapeHtml(sessionName(i.title, i.goal))}</a></span></li>`
  );
}
const logged = (items: LoggedItem[]): string => `<ul class="log">${items.map(loggedItem).join('')}</ul>`;

function sessionItem(s: ProjectSession): string {
  const name = sessionName(s.title, s.goal);
  return (
    `<li class="hit"><a class="hit-name" href="${sessionHref(s.session_id)}">${escapeHtml(name)}</a>` +
    (s.goal === null || s.goal === name ? '' : `<p class="hit-text">${escapeHtml(s.goal)}</p>`) +
    `<p class="hit-meta"><span class="tag">${escapeHtml(sourceName(s.source))}</span>` +
    (s.last_activity_at === null ? '' : timeTag(s.last_activity_at, 'inline')) +
    `${s.pending ? ' &middot; summary not written yet' : ''}</p></li>`
  );
}

const hidden = (name: string, value: string): string => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;

/** The older names shown under this project, each with a way back, and the form that adds one. */
function namesCard(db: Db, main: ProjectMember, older: ProjectMember[], csrf: string): string {
  const others = listMergedProjects(db)
    .map((p) => p.key)
    .filter((k) => k !== main.key);
  const list = older
    .map(
      (m) =>
        `<li><span class="mono">${escapeHtml(m.key)}</span> <form method="post" action="/projects/separate">${hidden('csrf', csrf)}${hidden('key', m.key)}` +
        `<button type="submit" class="quiet">Separate</button></form></li>`,
    )
    .join('');
  const add =
    others.length === 0
      ? ''
      : `<form method="post" action="/projects/merge" class="merge">${hidden('csrf', csrf)}${hidden('into', main.key)}` +
        `<label class="sr" for="older">Older name</label><select id="older" name="key" data-picker>${projectOptions(others, null, 'Choose a project')}</select>` +
        `<button type="submit">Show it here</button></form>`;
  return (
    `<details class="card names"${older.length === 0 ? '' : ' open'}><summary><h2>Older names</h2></summary>` +
    `<p class="muted">If this project was once stored under another name, show both here. Nothing is moved or deleted, and you can separate them again.</p>` +
    (list === '' ? '' : `<ul class="older">${list}</ul>`) +
    `${add}</details>`
  );
}

/** The key a project's page lives at: its own, or the project it is an older name of. Null when no project has it. */
export function projectAddress(db: Db, key: string): string | null {
  const resolved = resolveProject(db, key);
  return resolved.ok ? (mergedInto(db).get(resolved.key) ?? resolved.key) : null;
}

const heading = (main: ProjectMember, older: ProjectMember[]): string =>
  `<h1>${escapeHtml(projectName(main.key))}</h1><p class="intro mono">${escapeHtml(main.key)}` +
  `${older.length === 0 ? '' : ` <span class="muted">and ${older.map((m) => escapeHtml(m.key)).join(', ')}</span>`}</p>`;

/**
 * One project for its owner to read, in the order they asked for: where it stands now, what is
 * open, what was decided, then the sessions and documents behind it. `key` is a project's address.
 */
export function projectHomePage(db: Db, key: string, csrf: string): string {
  const members = projectFamily(db, key);
  const [main, ...older] = members as [ProjectMember, ...ProjectMember[]];
  const state = familyState(db, members);
  const said = splitBriefing(state?.body ?? '');
  const search = (type: string, text: string): string =>
    `<p class="footnote card-foot"><a href="/search?project=${escapeHtml(encodeURIComponent(main.key))}${type}">${text}</a></p>`;

  const now =
    state === null
      ? `<p class="muted">No briefing yet. One is written after the first summary.</p>`
      : `<p class="lead">${escapeHtml(state.summary)}</p>${said.current === '' ? '' : prose(said.current)}` +
        `<p class="footnote card-foot">Written ${timeTag(state.updated_at, 'inline')}${
          state.stale ? ` &middot; <span class="bad">out of date since a session changed</span>` : ''
        }</p>`;

  const loose = said.open === '' ? familyLog(db, members, 'open_items', LOOSE_OPEN).items : [];
  const open =
    said.open !== ''
      ? prose(said.open)
      : loose.length > 0
        ? `<p class="muted">From the latest sessions. Some may be done since.</p>${logged(loose)}`
        : `<p class="muted">Nothing noted.</p>`;

  const log = familyLog(db, members, 'decisions', DECISIONS);
  const all =
    log.total === 0
      ? ''
      : `<details class="fold"${said.decisions === '' ? ' open' : ''}><summary>${log.total === 1 ? 'The decision' : `All ${log.total} decisions`}, with the message behind each</summary>${logged(log.items)}` +
        (log.total > log.items.length ? `<p class="footnote card-foot"><a href="${projectHref(main.key)}?decisions=1">See all ${log.total}</a></p>` : '') +
        `</details>`;
  const decisions = said.decisions === '' && all === '' ? `<p class="muted">None noted.</p>` : `${said.decisions === '' ? '' : prose(said.decisions)}${all}`;

  const sessions = familySessions(db, members, SESSIONS);
  const docs = familyDocuments(db, members, DOCUMENTS);
  const documents =
    docs.count === 0
      ? ''
      : card(
          'Documents',
          `<div class="table-wrap"><table><thead><tr><th>Title</th><th>Updated</th></tr></thead><tbody>` +
            docs.documents
              .map(
                (d) =>
                  `<tr><td class="name"><a href="${sessionHref(d.session_id)}">${escapeHtml(d.title)}</a><span class="sub mono">${escapeHtml(d.path)}</span></td>` +
                  `<td>${d.updated_at === null ? '' : timeTag(d.updated_at)}</td></tr>`,
              )
              .join('') +
            `</tbody></table></div>` +
            search('&amp;type=doc', docs.count > docs.documents.length ? `Search all ${docs.count} documents` : 'Search these documents'),
        );

  return pageShell({
    title: projectName(main.key),
    active: 'projects',
    csrf,
    body:
      heading(main, older) +
      card('Where it stands now', now) +
      card('What&#39;s open', open) +
      card('Past decisions', decisions) +
      card(
        'Recent sessions and notes',
        (sessions.length === 0 ? `<p class="muted">Nothing yet.</p>` : `<ul class="hits">${sessions.map(sessionItem).join('')}</ul>`) +
          search('', 'Search everything in this project'),
      ) +
      documents +
      projectTagsCard(db, main.key) +
      (said.rest.trim() === '' ? '' : card('About', prose(said.rest))) +
      (isScratch(main.key) ? '' : namesCard(db, main, older, csrf)) +
      `<p class="footnote">Last synced ${timeTag(lastSynced(db, members), 'inline')}</p>`,
  });
}

/** Every decision of a project, newest first, a page at a time. */
export function decisionsPage(db: Db, key: string, page: number, csrf: string): string {
  const members = projectFamily(db, key);
  const [main, ...older] = members as [ProjectMember, ...ProjectMember[]];
  const { items, total } = familyLog(db, members, 'decisions', DECISIONS_PAGE, (page - 1) * DECISIONS_PAGE);
  const href = (n: number): string => `${projectHref(main.key)}?decisions=${n}`;
  const links = [
    page > 1 ? `<a href="${href(page - 1)}">Newer</a>` : '',
    page * DECISIONS_PAGE < total ? `<a href="${href(page + 1)}">Older</a>` : '',
  ].join('');
  return pageShell({
    title: `Decisions in ${projectName(main.key)}`,
    active: 'projects',
    csrf,
    body:
      heading(main, older) +
      `<p><a href="${projectHref(main.key)}">Back to the project</a></p>` +
      card(
        `${total} decision${total === 1 ? '' : 's'}`,
        items.length === 0 ? `<p class="muted">None here.</p>` : `<p class="muted">Newest first. A later one may have replaced an earlier one.</p>${logged(items)}`,
      ) +
      (links === '' ? '' : `<nav class="pager" aria-label="Pages">${links}</nav>`),
  });
}

/** Reads `?decisions=`: the page of the full list to show, or null for the project page itself. */
export function parseDecisions(params: URLSearchParams): number | null {
  const raw = params.get('decisions') ?? '';
  return /^[1-9]\d{0,3}$/.test(raw) ? Number(raw) : null;
}
