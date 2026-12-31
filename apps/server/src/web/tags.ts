import { browse } from '../browse.js';
import type { Db } from '../db.js';
import { mergedInto } from '../project-merges.js';
import { relatedSessions, projectTags } from '../related.js';
import { projectName } from '../store.js';
import { getTag, listHidden, listMergedTags, listTags, sessionTags, TAG_LABEL_MAX, type Tag, type TagCount, type TagRow } from '../tags.js';
import type { TagKind } from '../tag-rules.js';
import { escapeHtml, pageShell } from './html.js';
import { hitItem } from './explore.js';
import { smallGraph } from './graph.js';
import { projectHref, sessionHref, sessionName, tagHref } from './links.js';
import { timeTag } from './pages.js';

const KIND: Record<TagKind, string> = { tool: 'Tool', pr: 'Pull request', ticket: 'Ticket', file: 'File', link: 'Link', topic: 'Topic' };
const TOOLS = 300;
const SHARED = 100;
/** How many tags a session or project page shows. */
const CHIPS = 12;
const RELATED = 6;
/** Shared tags named beside a related session or project. */
const REASONS = 4;
const RECENT = 15;

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const hidden = (name: string, value: string | number): string => `<input type="hidden" name="${name}" value="${escapeHtml(String(value))}">`;
const chip = (t: Tag): string => `<a class="tag" href="${tagHref(t.id)}">${escapeHtml(t.label)}</a>`;
const chips = (tags: Tag[]): string => (tags.length === 0 ? '' : `<p class="tags">${tags.map(chip).join('')}</p>`);
const reasons = (shared: Tag[]): string => `<p class="hit-meta">Both have ${shared.slice(0, REASONS).map((t) => escapeHtml(t.label)).join(', ')}</p>`;

/** What a session's page shows of its tags: the tags, then the sessions that share them. Empty when it has none. */
export function sessionTagsCard(db: Db, sessionRowId: number): string {
  // A file or link only this session has leads nowhere; it is in the session's own list already.
  const tags = sessionTags(db, sessionRowId).filter((t) => t.kind === 'tool' || t.kind === 'topic' || t.sessions > 1);
  if (tags.length === 0) return '';
  const related = relatedSessions(db, sessionRowId, RELATED);
  const list = related
    .map(
      (r) =>
        `<li class="hit"><a class="hit-name" href="${sessionHref(r.session_id)}">${escapeHtml(sessionName(r.title, r.goal))}</a>` +
        `<p class="hit-meta"><a href="${projectHref(r.project)}">${escapeHtml(projectName(r.project))}</a>${r.last_activity_at === null ? '' : ` &middot; ${timeTag(r.last_activity_at, 'when')}`}</p>${reasons(r.shared)}</li>`,
    )
    .join('');
  return (
    `<section class="card"><h2>Tags</h2>${chips(tags.slice(0, CHIPS))}` +
    (list === '' ? '' : `<details class="fold"><summary>Related sessions (${related.length})</summary><ul class="hits">${list}</ul></details>`) +
    `</section>`
  );
}

/** What a project's page shows: the tools it uses, then the projects that use the same. */
export function projectTagsCard(db: Db, key: string): string {
  const { tags, related } = projectTags(db, key, RELATED);
  if (tags.length === 0 && related.length === 0) return '';
  const graph = smallGraph(db, [key]);
  return (
    `<section class="card${graph === '' ? '' : ' with-graph'}"><div><h2>Tags</h2>${chips(tags.slice(0, CHIPS))}` +
    (related.length === 0
      ? ''
      : `<h2 class="related">Related projects</h2><ul class="hits">${related
          .map((r) => `<li class="hit"><a class="hit-name" href="${projectHref(r.key)}">${escapeHtml(projectName(r.key))}</a>${reasons(r.shared)}</li>`)
          .join('')}</ul>`) +
    `</div>${graph}</section>`
  );
}

function tagTable(rows: TagCount[], withKind: boolean): string {
  return (
    `<div class="table-wrap"><table class="tag-list"><thead><tr><th>Tag</th>${withKind ? '<th>Kind</th>' : ''}<th class="num">Projects</th><th class="num">Sessions</th></tr></thead><tbody>` +
    rows
      .map(
        (t) =>
          `<tr data-filter-text="${escapeHtml(t.label.toLowerCase())}"><td class="name"><a href="${tagHref(t.id)}">${escapeHtml(t.label)}</a></td>` +
          `${withKind ? `<td>${KIND[t.kind]}</td>` : ''}<td class="num">${t.projects}</td><td class="num">${t.sessions}</td></tr>`,
      )
      .join('') +
    `</tbody></table></div>`
  );
}

/** Every tag worth opening: the tools, then what two sessions or more share. */
export function tagsPage(db: Db, csrf: string, problem = false): string {
  const tools = listTags(db, ['tool', 'topic'], 1, TOOLS);
  const shared = listTags(db, ['ticket', 'pr', 'file', 'link'], 2, SHARED);
  const removed = listHidden(db);
  return pageShell({
    title: 'Tags',
    active: 'projects',
    csrf,
    body:
      `<h1>Tags</h1><p class="intro">Read from the summaries of your sessions and notes, by rules and without AI.</p>` +
      `<div class="toolbar"><label class="sr" for="tag-filter">Filter tags</label><input type="search" id="tag-filter" class="jsonly" placeholder="Filter tags" data-filter-rows="table.tag-list" autocomplete="off"><a href="/graph">Graph</a></div>` +
      `<section class="card"><h2>Tools and services</h2>${tools.length === 0 ? `<p class="muted">None yet.</p>` : tagTable(tools, false)}</section>` +
      (shared.length === 0
        ? ''
        : `<section class="card"><h2>Tickets, pull requests, files and links</h2><p class="muted">Those that at least two sessions share.${shared.length === SHARED ? ` The first ${SHARED}.` : ''}</p>${tagTable(shared, true)}</section>`) +
      `<p class="muted filter-none" hidden>No tag matches.</p>` +
      `<section class="card"><h2>Add a tool</h2>${problem ? `<p class="bad">Give it a name of up to ${TAG_LABEL_MAX} characters.</p>` : ''}` +
      `<p class="muted">Every session is checked for its name and the other words, whole words only.</p>` +
      `<form method="post" action="/tags/add" class="merge">${hidden('csrf', csrf)}<label class="sr" for="tool-name">Name</label><input type="text" id="tool-name" name="name" maxlength="${TAG_LABEL_MAX}" placeholder="Name" required>` +
      `<label class="sr" for="tool-words">Other words</label><input type="text" id="tool-words" name="words" maxlength="300" placeholder="Other words, with commas"><button type="submit">Add</button></form></section>` +
      (removed.length === 0
        ? ''
        : `<details class="card names"><summary><h2>Removed tags</h2></summary><ul class="older">${removed
            .map(
              (t) =>
                `<li>${escapeHtml(t.label)} <form method="post" action="/tags/show">${hidden('csrf', csrf)}${hidden('id', t.id)}<button type="submit" class="quiet">Bring back</button></form></li>`,
            )
            .join('')}</ul></details>`),
  });
}

/** One tag: the projects that have it, the newest sessions, and the owner's changes to it. */
export function tagPage(db: Db, tag: TagRow, csrf: string): string {
  const { hits, more } = browse(db, { query: '', tagId: tag.id, offset: 0, limit: RECENT });
  const merged = mergedInto(db);
  const counts = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT p.key, COUNT(DISTINCT v.session_id) AS n FROM shown_tags v JOIN sessions s ON s.id = v.session_id JOIN projects p ON p.id = s.project_id
       WHERE v.tag_id = ? GROUP BY p.id`,
    )
    .all(tag.id) as { key: string; n: number }[]) {
    const key = merged.get(r.key) ?? r.key;
    counts.set(key, (counts.get(key) ?? 0) + r.n);
  }
  const projects = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const total = projects.reduce((n, [, c]) => n + c, 0);
  const search = `/search?tag=${tag.id}`;
  const older = listMergedTags(db, tag.id);
  // Only a name for the same thing can be merged: two pull requests or files are never one.
  const others = tag.kind === 'tool' || tag.kind === 'topic' ? listTags(db, [tag.kind], 1, 1000).filter((t) => t.id !== tag.id) : [];
  const form = (action: string, fields: string, button: string, cls = ''): string =>
    `<form method="post" action="/tags/${action}" class="merge">${hidden('csrf', csrf)}${hidden('id', tag.id)}${fields}<button type="submit"${cls}>${button}</button></form>`;
  const change =
    `<details class="card names"${older.length === 0 ? '' : ' open'}><summary><h2>Change this tag</h2></summary>` +
    form('rename', `<label class="sr" for="label">Name</label><input type="text" id="label" name="label" maxlength="${Math.max(TAG_LABEL_MAX, tag.label.length)}" value="${escapeHtml(tag.label)}" required>`, 'Rename') +
    (others.length === 0
      ? ''
      : form(
          'merge',
          `<label class="sr" for="into">Same as</label><select id="into" name="into"><option value="">Same as another tag</option>${others
            .sort((a, b) => a.label.localeCompare(b.label))
            .map((t) => `<option value="${t.id}">${escapeHtml(t.label)}</option>`)
            .join('')}</select>`,
          'Merge',
        )) +
    (older.length === 0
      ? ''
      : `<p>Also counted here:</p><ul class="older">${older
          .map((t) => `<li>${escapeHtml(t.label)} <form method="post" action="/tags/separate">${hidden('csrf', csrf)}${hidden('id', t.id)}<button type="submit" class="quiet">Separate</button></form></li>`)
          .join('')}</ul>`) +
    form('hide', '', 'Remove this tag', ' class="danger"') +
    `<p class="muted">You can bring a removed tag back from the list of tags.</p></details>`;

  return pageShell({
    title: tag.label,
    active: 'projects',
    csrf,
    body:
      `<h1 class="wrap">${escapeHtml(tag.label)}</h1><p class="intro"><span class="tag">${KIND[tag.kind]}</span>${plural(total, 'session')} in ${plural(projects.length, 'project')} &middot; <a href="/tags">All tags</a></p>` +
      `<section class="card"><h2>Projects</h2>${
        projects.length === 0
          ? `<p class="muted">Nothing has this tag yet.</p>`
          : `<div class="table-wrap"><table><tbody>${projects
              .map(
                ([k, n]) =>
                  `<tr><td class="name"><a href="${projectHref(k)}">${escapeHtml(projectName(k))}</a></td><td class="num"><a href="${search}&amp;project=${escapeHtml(encodeURIComponent(k))}">${plural(n, 'session')}</a></td></tr>`,
              )
              .join('')}</tbody></table></div>`
      }</section>` +
      (hits.length === 0
        ? ''
        : `<section class="card"><h2>Newest sessions</h2><ul class="hits">${hits.map((h) => hitItem(h)).join('')}</ul>` +
          `<p class="footnote card-foot"><a href="${search}">${more ? 'See and search them all' : 'Search these'}</a></p></section>`) +
      change,
  });
}

/** The 404 for a tag that does not exist, or no longer does. */
export function tagNotFoundPage(csrf: string): string {
  return pageShell({ title: 'Not found', active: 'projects', csrf, body: `<h1>No such tag</h1><p>It may have gone with the last session that had it. <a href="/tags">All tags</a></p>` });
}

/** Reads a tag's id from an address or a form. Digits only and a safe size, so nothing odd reaches the bind parameter. */
export function parseTagId(raw: string | null): number | null {
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

/** The tag an id leads to: itself, or the one it is shown as. Null when there is none, or it was removed. */
export function shownTag(db: Db, id: number | null): TagRow | null {
  const tag = id === null ? null : getTag(db, id);
  const shown = tag?.into_id == null ? tag : getTag(db, tag.into_id);
  return shown === null || shown.hidden ? null : shown;
}
