import type { Db } from '../db.js';
import { fullGraph, graphAround, workProjects, type Graph, type GraphProject } from '../graph.js';
import { LABEL_HEIGHT, layout } from '../graph-layout.js';
import { logger } from '../logger.js';
import { listMergedProjects, projectFamily } from '../project-merges.js';
import { familyLog, lastSyncedProject, type SyncedProject } from '../project-view.js';
import { byRarity, type TagLinks } from '../related.js';
import { isScratch } from '../store.js';
import { refreshTags, type Tag } from '../tags.js';
import { escapeHtml, pageShell } from './html.js';
import { projectHref, sessionHref, tagHref } from './links.js';
import { timeTag } from './pages.js';

const LABEL_MAX = 24;
/** About how wide a letter of a 12px name is. Names are only kept apart with it, so close is enough. */
const LETTER = 6.6;
/** Decisions shown for a picked project. */
const DECISIONS = 3;
/** Tags of the last synced project named above the home page's graph. */
const HOME_TAGS = 8;
/** The small graph beside a page. */
const SMALL = { tags: 7, projects: 6, spread: 46 };

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const clip = (s: string): string => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s);
/** What the script and a link to the map call a dot. */
const projectId = (key: string): string => `p:${key}`;
const tagId = (t: Tag): string => `t:${t.id}`;
export const mapHref = (key: string): string => `/graph#${escapeHtml(encodeURIComponent(projectId(key)))}`;

/**
 * The graph as a drawing that needs no script: every dot is a link to its page. `lit` draws the
 * focus and what it links to brighter than the rest.
 */
function drawing(g: Graph, spread: number, focus: string | null, lit = false): string {
  const near = new Set(lit ? g.tags.filter((t) => t.projects.includes(focus!)).map((t) => t.tag.id) : []);
  const dots = [
    ...g.projects.map((p) => ({
      id: projectId(p.key),
      href: projectHref(p.key),
      name: p.name,
      cls: p.key !== focus ? 'project' : lit ? 'project focus on picked' : 'project focus',
      // Area follows the number of sessions, within reason.
      r: Math.min(20, 6 + Math.sqrt(p.sessions) * 0.9),
      about: `${p.name}: ${plural(p.sessions, 'session')}${lit && p.key === focus ? ', last synced' : ''}`,
    })),
    ...g.tags.map((t) => ({
      id: tagId(t.tag),
      href: tagHref(t.tag.id),
      name: t.tag.label,
      cls: near.has(t.tag.id) ? 'topic on' : 'topic',
      r: Math.min(9, 3.5 + t.projects.length * 0.5),
      about: `${t.tag.label}: links ${plural(t.projects.length, 'project')} here`,
    })),
  ];
  const place = new Map(dots.map((d, i) => [d.id, i]));
  const links = g.tags.flatMap((t) => t.projects.map((k): [number, number] => [place.get(projectId(k))!, place.get(tagId(t.tag))!]));
  const { at, box } = layout(
    dots.map((d) => ({ r: d.r, label: clip(d.name).length * LETTER })),
    links,
    spread,
  );
  const lines = links
    .map(([a, b]) => `<line${lit && dots[a]!.id === projectId(focus!) ? ' class="on"' : ''} data-a="${a}" data-b="${b}" x1="${at[a]!.x}" y1="${at[a]!.y}" x2="${at[b]!.x}" y2="${at[b]!.y}"/>`)
    .join('');
  const nodes = dots
    .map(
      (d, i) =>
        `<a class="node ${d.cls}" data-id="${escapeHtml(d.id)}" href="${d.href}" transform="translate(${at[i]!.x} ${at[i]!.y})"><title>${escapeHtml(d.about)}</title>` +
        `<circle r="${d.r.toFixed(1)}"/><text y="${(d.r + LABEL_HEIGHT - 5).toFixed(1)}">${escapeHtml(clip(d.name))}</text></a>`,
    )
    .join('');
  return `<svg${lit ? ' class="picking"' : ''} viewBox="${box.x} ${box.y} ${box.w} ${box.h}" width="${Math.ceil(box.w)}" role="group" aria-label="Projects and the tags they share"><g class="lines">${lines}</g>${nodes}</svg>`;
}

const chip = (t: Tag): string => `<a class="tag" href="${tagHref(t.id)}">${escapeHtml(t.label)}</a>`;
const chips = (tags: Tag[]): string => `<p class="tags">${tags.map(chip).join('')}</p>`;
const ZOOM = `<span class="jsonly zoom"><button type="button" data-zoom="in" aria-label="Zoom in" title="Zoom in">+</button><button type="button" data-zoom="out" aria-label="Zoom out" title="Zoom out">&minus;</button><button type="button" data-zoom="fit">Show all</button></span>`;

function projectPanel(db: Db, p: GraphProject, tags: TagLinks[]): string {
  const { items } = familyLog(db, projectFamily(db, p.key), 'decisions', DECISIONS);
  return (
    `<section class="card" data-panel="${escapeHtml(projectId(p.key))}" hidden><h2><a href="${projectHref(p.key)}">${escapeHtml(p.name)}</a></h2>` +
    `<p class="muted">${plural(p.sessions, 'session')}${p.last_activity_at === null ? '' : `, last active ${timeTag(p.last_activity_at, 'ago')}`}</p>` +
    chips(tags.map((t) => t.tag)) +
    (items.length === 0
      ? ''
      : `<h3>Latest decisions</h3><ul class="log">${items.map((i) => `<li>${escapeHtml(i.text)} <a class="cite" href="${sessionHref(i.session_id, i.seq)}">see session</a></li>`).join('')}</ul>`) +
    `<p class="footnote card-foot"><a href="${projectHref(p.key)}">Open the project</a></p></section>`
  );
}

function tagPanel(t: TagLinks, byKey: Map<string, GraphProject>): string {
  return (
    `<section class="card" data-panel="${escapeHtml(tagId(t.tag))}" hidden><h2><a href="${tagHref(t.tag.id)}">${escapeHtml(t.tag.label)}</a></h2>` +
    `<p class="muted">Links ${plural(t.projects.length, 'project')}</p><ul>${t.projects
      .map((k) => byKey.get(k)!)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => `<li><a href="${projectHref(p.key)}">${escapeHtml(p.name)}</a></li>`)
      .join('')}</ul>` +
    `<p class="footnote card-foot"><a href="${tagHref(t.tag.id)}">See its sessions</a></p></section>`
  );
}

/** Which projects are work: ticked here, kept in the hub, and used by nothing but the graph. */
function workForm(db: Db, work: Set<string>, csrf: string): string {
  const projects = listMergedProjects(db)
    .filter((p) => !isScratch(p.key))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (projects.length === 0) return '';
  return (
    `<details class="card names"><summary><h2>Work projects</h2></summary><p class="muted">Tick the projects that are work. Hide work then leaves them off the graph, for when others can see your screen. The other pages still show them.</p>` +
    `<form method="post" action="/graph/work"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><ul class="ticks">${projects
      .map((p) => `<li><label title="${escapeHtml(p.key)}"><input type="checkbox" name="key" value="${escapeHtml(p.key)}"${work.has(p.key) ? ' checked' : ''}> ${escapeHtml(p.name)}</label></li>`)
      .join('')}</ul><button type="submit">Save</button></form></details>`
  );
}

/**
 * The map at the top of the home page, with the last synced project and its tags lit. The rest of
 * that page does not depend on it, so when it can't be drawn it says so and the page still opens.
 */
export function homeGraph(db: Db): string {
  try {
    refreshTags(db);
    return drawnHome(fullGraph(db, false), lastSyncedProject(db));
  } catch (e) {
    logger.error('home graph not drawn', { err: e instanceof Error ? (e.stack ?? e.message) : String(e) });
    return homeCard(null, `<p class="muted">The graph can&#39;t be drawn right now. The rest of this page still works.</p>`);
  }
}

/** `href` is where the full graph opens, or null when it would have nothing to show. */
const homeCard = (href: string | null, body: string): string =>
  `<section class="card home-graph" aria-labelledby="home-graph"><div class="feed-head"><h2 id="home-graph">Graph</h2>${href === null ? '' : `<a class="button" href="${href}">Open full graph</a>`}</div>${body}</section>`;

function drawnHome(g: Graph, last: SyncedProject | null): string {
  if (last === null) return homeCard(null, `<p class="muted">Your projects, and the tags that link them, show here after the first sync.</p>`);
  const lit = g.projects.some((p) => p.key === last.key);
  const tags = g.tags.filter((t) => t.projects.includes(last.key)).sort(byRarity);
  const more = tags.length - HOME_TAGS;
  const href = lit ? mapHref(last.key) : '/graph';
  const linked = g.projects.length > 0;
  const synced =
    `<p class="home-synced">Last synced: <a href="${projectHref(last.key)}">${escapeHtml(last.name)}</a>, ${timeTag(last.synced_at, 'ago')}` +
    (linked && !lit ? '. It shares no tag with another project yet, so nothing is highlighted.' : '') +
    `</p>`;
  if (!linked) return homeCard(href, `${synced}<p class="muted">No two projects share a tag yet. Tags are read from summaries, so the graph fills in as those are written.</p>`);
  return homeCard(
    href,
    synced +
      (lit ? `<p class="tags">${tags.slice(0, HOME_TAGS).map((t) => chip(t.tag)).join('')}${more > 0 ? `<a class="tag" href="${href}">and ${more} more</a>` : ''}</p>` : '') +
      `<a class="skip" href="#after-graph">Skip the graph</a>` +
      `<div class="graph" data-graph="home">${drawing(g, 70, lit ? last.key : null, lit)}</div>` +
      `<div class="graph-foot" id="after-graph" tabindex="-1"><p class="footnote"><span class="dot project"></span> Project <span class="dot topic"></span> Tag</p>${ZOOM}</div>`,
  );
}

/** The map of everything. `hideWork` leaves work projects out of the page altogether, their names included. */
export function graphPage(db: Db, hideWork: boolean, csrf: string): string {
  const g = fullGraph(db, hideWork);
  const work = workProjects(db);
  const byKey = new Map(g.projects.map((p) => [p.key, p]));
  const tagsOf = (key: string): TagLinks[] => g.tags.filter((t) => t.projects.includes(key)).sort(byRarity);
  const tools =
    `<div class="toolbar graph-tools">` +
    (g.projects.length === 0
      ? ''
      : `<label class="sr" for="graph-find">Find on the graph</label><input type="search" id="graph-find" class="jsonly" placeholder="Find a project or tag" autocomplete="off">${ZOOM}`) +
    (hideWork ? `<a href="/graph">Show work</a><span class="muted">Work is hidden</span>` : work.size > 0 ? `<a href="/graph?work=hide">Hide work</a>` : '') +
    `<a href="/tags">Tags</a></div>`;
  const list = g.projects
    .map((p) => `<li class="hit"><a class="hit-name" href="${projectHref(p.key)}">${escapeHtml(p.name)}</a>${chips(tagsOf(p.key).map((t) => t.tag))}</li>`)
    .join('');
  return pageShell({
    title: 'Graph',
    active: 'projects',
    csrf,
    body:
      `<h1>Graph</h1><p class="intro">Your projects, and the tags that link them.</p>${tools}` +
      (g.projects.length === 0
        ? `<section class="card"><p class="muted">No two projects share a tag yet.</p></section>`
        : `<div class="map"><div class="card graph" data-graph="map">${drawing(g, 70, null)}</div><div class="map-side" aria-live="polite">` +
          `<section class="card" data-panel=""><p class="graph-key"><span class="dot project"></span> Project, larger with more sessions</p><p class="graph-key"><span class="dot topic"></span> Tag</p>` +
          `<p class="muted jsonly">Pick a dot to see what it links to and what was decided last. Drag to move around, scroll or pinch to zoom.</p></section>` +
          g.projects.map((p) => projectPanel(db, p, tagsOf(p.key))).join('') +
          g.tags.map((t) => tagPanel(t, byKey)).join('') +
          `</div></div><details class="card names"><summary><h2>As a list</h2></summary><ul class="hits">${list}</ul></details>`) +
      (g.alone.length === 0
        ? ''
        : `<details class="card names"><summary><h2>Not linked (${g.alone.length})</h2></summary><p class="muted">These share no tag with another project yet.</p><ul>${g.alone
            .map((p) => `<li><a href="${projectHref(p.key)}">${escapeHtml(p.name)}</a></li>`)
            .join('')}</ul></details>`) +
      (hideWork ? '' : workForm(db, work, csrf)),
  });
}

/** The small graph for beside a page about these projects: folded on a phone, open on a wide screen. Empty when they share nothing. */
export function smallGraph(db: Db, keys: string[]): string {
  const g = graphAround(db, keys, SMALL.tags, SMALL.projects);
  if (g === null) return '';
  const focus = new Set(keys).size === 1 ? keys[0]! : null;
  return (
    `<details class="small-graph" data-open-wide><summary>Graph</summary><div class="graph" data-graph="small">${drawing(g, SMALL.spread, focus)}</div>` +
    `<p class="footnote"><a href="${focus === null ? '/graph' : mapHref(focus)}">Open the full graph</a></p></details>`
  );
}
