import type { Db } from './db.js';
import { listMergedProjects, mergedInto } from './project-merges.js';
import { byRarity, projectLinks, type TagLinks } from './related.js';
import { isScratch } from './store.js';

export interface GraphProject {
  key: string;
  name: string;
  sessions: number;
  last_activity_at: string | null;
}

export interface Graph {
  projects: GraphProject[];
  /** Each tag drawn, with the keys of the drawn projects it links. */
  tags: TagLinks[];
}

export interface FullGraph extends Graph {
  /** Projects that share nothing, so the drawing leaves them out. Newest activity first. */
  alone: GraphProject[];
}

/** More tags than this and the map is a tangle; the ones that link the most projects are kept. */
const MAP_TAGS = 80;

/** The projects the owner marked as work, by the key each is shown under. */
export function workProjects(db: Db): Set<string> {
  const merged = mergedInto(db);
  return new Set((db.prepare('SELECT project_key AS k FROM work_projects').all() as { k: string }[]).map(({ k }) => merged.get(k) ?? k));
}

/** Marks exactly these projects as work. A key that is no project is left out. */
export function setWorkProjects(db: Db, keys: string[]): void {
  db.transaction(() => {
    db.prepare('DELETE FROM work_projects').run();
    const mark = db.prepare('INSERT OR IGNORE INTO work_projects(project_key) SELECT key FROM projects WHERE key = ?');
    for (const k of keys) mark.run(k);
  })();
}

/** The projects a graph can draw: scratch folders never are, and work is left out when asked. */
function drawable(db: Db, hideWork: boolean): GraphProject[] {
  const work = hideWork ? workProjects(db) : new Set<string>();
  return listMergedProjects(db)
    .filter((p) => !isScratch(p.key) && !work.has(p.key))
    .map((p) => ({ key: p.key, name: p.name, sessions: p.session_count, last_activity_at: p.last_activity_at }));
}

/** The links among these projects only. A tag that links fewer than two of them is left out. */
const within = (links: TagLinks[], keys: Set<string>): TagLinks[] =>
  links.map((l) => ({ tag: l.tag, projects: l.projects.filter((k) => keys.has(k)) })).filter((l) => l.projects.length > 1);

/** Every project that shares a tag with another. */
export function fullGraph(db: Db, hideWork: boolean): FullGraph {
  const all = drawable(db, hideWork);
  const tags = within(projectLinks(db).links, new Set(all.map((p) => p.key)))
    .sort((a, b) => b.projects.length - a.projects.length || a.tag.label.localeCompare(b.tag.label))
    .slice(0, MAP_TAGS);
  const linked = new Set(tags.flatMap((t) => t.projects));
  return { projects: all.filter((p) => linked.has(p.key)), tags, alone: all.filter((p) => !linked.has(p.key)) };
}

/**
 * A small graph for beside a page. For one project: its rarest tags and who shares them. For
 * several: the tags that link them to each other. Null when there is nothing to draw.
 */
export function graphAround(db: Db, keys: string[], maxTags: number, maxProjects: number): Graph | null {
  const all = new Map(drawable(db, false).map((p) => [p.key, p]));
  const focus = [...new Set(keys)].filter((k) => all.has(k)).slice(0, maxProjects);
  if (focus.length === 0) return null;
  let tags = within(projectLinks(db).links, new Set(focus.length === 1 ? all.keys() : focus)).filter((l) => l.projects.includes(focus[0]!) || focus.length > 1);
  const shown = new Set(focus);
  if (focus.length === 1) {
    tags = tags.sort(byRarity).slice(0, maxTags);
    const shares = new Map<string, number>();
    for (const l of tags) for (const k of l.projects) if (k !== focus[0]) shares.set(k, (shares.get(k) ?? 0) + 1 / l.projects.length);
    for (const [k] of [...shares].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, maxProjects - 1)) shown.add(k);
    tags = within(tags, shown);
  } else {
    tags = tags.sort((a, b) => b.projects.length - a.projects.length || a.tag.label.localeCompare(b.tag.label)).slice(0, maxTags);
  }
  if (tags.length === 0) return null;
  const linked = new Set(tags.flatMap((t) => t.projects));
  return { projects: [...shown].filter((k) => linked.has(k)).map((k) => all.get(k)!), tags };
}
