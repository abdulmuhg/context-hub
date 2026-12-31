import { OPEN_ITEMS, sectionBullets } from '@context-hub/core';
import type { Db } from '../db.js';
import { listMergedProjects, projectFamily, type MergedProject } from '../project-merges.js';
import { familyState } from '../project-view.js';
import { isScratch } from '../store.js';
import { SEARCH_BAR } from './explore.js';
import { homeGraph } from './graph.js';
import { computeHealth } from './health.js';
import { escapeHtml, pageShell } from './html.js';
import { projectHref } from './links.js';
import { renderMarkdown } from './markdown.js';
import { timeTag } from './pages.js';
import type { WebConfig } from './routes.js';

const PROJECTS = 8;
/** Projects with loose ends on the home page, and how many each shows there. */
const LOOSE_PROJECTS = 5;
const LOOSE_EACH = 2;

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const ago = (p: MergedProject): string => (p.last_activity_at === null ? '' : timeTag(p.last_activity_at, 'ago'));

/** What a project's briefing says is open. The briefing drops an item once a later session settles it, so old ones do not pile up. */
function looseEnds(db: Db, p: MergedProject): string[] {
  const state = familyState(db, projectFamily(db, p.key));
  return state === null ? [] : sectionBullets(state.body, OPEN_ITEMS);
}

const items = (list: string[]): string => renderMarkdown(list.map((i) => `- ${i}`).join('\n'));

/** Where the hub opens: the search box, the graph (HOME_GRAPH), the projects by newest activity, and what they have left open. */
export function homePage(db: Db, cfg: WebConfig, now: string, csrf: string): string {
  const projects = listMergedProjects(db).filter((p) => !isScratch(p.key));
  const recent = projects
    .slice(0, PROJECTS)
    .map(
      (p) =>
        `<li class="hit"><a class="hit-name" href="${projectHref(p.key)}">${escapeHtml(p.name)}</a>` +
        (p.summary === null ? '' : `<p class="hit-text clamp">${escapeHtml(p.summary)}</p>`) +
        `<p class="hit-meta">${ago(p)}${p.last_activity_at === null ? '' : ' &middot; '}${plural(p.session_count, 'session')}</p></li>`,
    )
    .join('');
  const loose: string[] = [];
  for (const p of projects) {
    if (loose.length === LOOSE_PROJECTS) break;
    const open = looseEnds(db, p);
    if (open.length === 0) continue;
    const more = open.length - LOOSE_EACH;
    loose.push(
      `<li class="hit"><a class="hit-name" href="${projectHref(p.key)}">${escapeHtml(p.name)}</a><div class="loose">${items(open.slice(0, LOOSE_EACH))}</div>` +
        (more > 0 ? `<p class="hit-meta">and ${more} more</p>` : '') +
        `</li>`,
    );
  }
  // Health has its own page, so the one thing this page says about it is that something is wrong.
  const problems = computeHealth(db, cfg, now).problems.length;
  return pageShell({
    title: 'Home',
    active: 'home',
    csrf,
    body:
      `<h1 class="sr">Home</h1><div class="home-search">${SEARCH_BAR.replace('<input ', '<input autofocus ')}</div>` +
      (problems === 0 ? '' : `<p class="home-alert"><a href="/sync#notifications">${plural(problems, 'problem')} with syncing or summaries</a></p>`) +
      (cfg.homeGraph === true ? homeGraph(db) : '') +
      `<div class="home"><section class="card"><div class="feed-head"><h2>Projects</h2>${cfg.homeGraph === true ? '' : '<a href="/graph">Graph</a>'}<a href="/tags">Tags</a></div>` +
      (recent === '' ? `<p class="muted">No projects yet.</p>` : `<ul class="hits">${recent}</ul>`) +
      `<p class="footnote card-foot"><a href="/projects">All projects</a></p></section>` +
      `<section class="card"><h2>Loose ends</h2>` +
      (loose.length === 0
        ? `<p class="muted">Nothing noted as open.</p>`
        : `<ul class="hits">${loose.join('')}</ul><p class="footnote card-foot"><a href="/loose-ends">All loose ends</a></p>`) +
      `</section></div>`,
  });
}

/** Everything the briefings say is open, the project untouched for longest first. */
export function looseEndsPage(db: Db, csrf: string): string {
  const cards = listMergedProjects(db)
    .filter((p) => !isScratch(p.key))
    .reverse()
    .flatMap((p) => {
      const open = looseEnds(db, p);
      return open.length === 0
        ? []
        : [
            `<section class="card"><div class="feed-head"><h2><a href="${projectHref(p.key)}">${escapeHtml(p.name)}</a></h2><span class="muted">${ago(p)}</span></div><div class="state">${items(open)}</div></section>`,
          ];
    });
  return pageShell({
    title: 'Loose ends',
    active: 'home',
    csrf,
    body:
      `<h1>Loose ends</h1><p class="intro">What each project&#39;s briefing says is still open. The projects untouched for longest come first.</p>` +
      (cards.length === 0 ? `<section class="card"><p class="muted">Nothing noted as open.</p></section>` : cards.join('')),
  });
}
