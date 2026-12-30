import type { Db } from './db.js';
import { getDigest } from './digest-store.js';
import { mergedInto } from './project-merges.js';
import { publicId } from './store.js';
import { sessionTags, type Tag } from './tags.js';

export interface RelatedSession {
  session_id: string;
  title: string;
  goal: string | null;
  project: string;
  last_activity_at: string | null;
  /** What both have, the rarest first. */
  shared: Tag[];
}

export interface RelatedProject {
  key: string;
  shared: Tag[];
}

/** A tag on more than this share of everything says nothing about what belongs together. */
const COMMON = 1 / 4;
/** Below this many projects or sessions, any tag may be on a quarter of them. */
const ENOUGH = 8;

const rarity = (total: number, having: number): number => Math.log((total + 1) / having);

/** The sessions that share the most, and the rarest, tags with this one. One shared tool is too little on its own. */
export function relatedSessions(db: Db, sessionRowId: number, limit: number): RelatedSession[] {
  const total = (db.prepare('SELECT COUNT(*) AS n FROM session_tagged').get() as { n: number }).n;
  const having = db.prepare('SELECT DISTINCT session_id AS id FROM shown_tags WHERE tag_id = ? AND session_id <> ?');
  const scores = new Map<number, { score: number; tags: { tag: Tag; weight: number }[] }>();
  for (const tag of sessionTags(db, sessionRowId)) {
    if (tag.sessions < 2 || (total >= ENOUGH && tag.sessions > total * COMMON)) continue;
    const weight = rarity(total, tag.sessions);
    for (const { id } of having.all(tag.id, sessionRowId) as { id: number }[]) {
      const s = scores.get(id) ?? { score: 0, tags: [] };
      s.score += weight;
      s.tags.push({ tag: { id: tag.id, kind: tag.kind, label: tag.label }, weight });
      scores.set(id, s);
    }
  }
  const row = db.prepare(
    `SELECT s.source, s.source_session_id, s.title, s.last_activity_at, p.key AS project FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?`,
  );
  return [...scores]
    .filter(([, s]) => s.tags.length > 1 || s.tags[0]!.tag.kind !== 'tool')
    .sort(([a, x], [b, y]) => y.score - x.score || b - a)
    .slice(0, limit)
    .map(([id, s]) => {
      const r = row.get(id) as { source: string; source_session_id: string; title: string; last_activity_at: string | null; project: string };
      return {
        session_id: publicId(r.source, r.source_session_id),
        title: r.title,
        goal: getDigest(db, id)?.body?.goal ?? null,
        project: r.project,
        last_activity_at: r.last_activity_at,
        shared: s.tags.sort((a, b) => b.weight - a.weight).map((t) => t.tag),
      };
    });
}

/** How many sessions of each project have each tag, with older names counted into their project. */
function projectTagCounts(db: Db): { counts: Map<string, Map<number, number>>; tags: Map<number, Tag>; projects: number } {
  const merged = mergedInto(db);
  const rows = db
    .prepare(
      `SELECT p.key AS project, v.tag_id AS id, v.kind, v.label, COUNT(DISTINCT v.session_id) AS n
       FROM shown_tags v JOIN sessions s ON s.id = v.session_id JOIN projects p ON p.id = s.project_id
       WHERE v.kind <> 'file' GROUP BY p.id, v.tag_id`,
    )
    .all() as (Tag & { project: string; n: number })[];
  const counts = new Map<string, Map<number, number>>();
  const tags = new Map<number, Tag>();
  for (const r of rows) {
    const key = merged.get(r.project) ?? r.project;
    const mine = counts.get(key) ?? new Map<number, number>();
    mine.set(r.id, (mine.get(r.id) ?? 0) + r.n);
    counts.set(key, mine);
    tags.set(r.id, { id: r.id, kind: r.kind, label: r.label });
  }
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number };
  return { counts, tags, projects: n - merged.size };
}

/** One passing mention links nothing: a tool counts for a project from its second session on. */
const counts = (tag: Tag, sessions: number): boolean => sessions >= (tag.kind === 'tool' ? 2 : 1);

export interface ProjectTags {
  /** The project's own tools and topics, most used first. */
  tags: (Tag & { sessions: number })[];
  related: RelatedProject[];
}

/** What a project uses, and the projects that share the most of it. `key` is a project's address, not an older name. */
export function projectTags(db: Db, key: string, limit: number): ProjectTags {
  const all = projectTagCounts(db);
  const mine = [...(all.counts.get(key) ?? [])]
    .map(([id, sessions]) => ({ ...all.tags.get(id)!, sessions }))
    .filter((t) => counts(t, t.sessions));
  const related = new Map<string, { score: number; tags: { tag: Tag; weight: number }[] }>();
  for (const { sessions: _own, ...tag } of mine) {
    const others = [...all.counts].filter(([k, c]) => k !== key && counts(tag, c.get(tag.id) ?? 0)).map(([k]) => k);
    if (others.length === 0 || (all.projects >= ENOUGH && others.length + 1 > all.projects * COMMON)) continue;
    const weight = rarity(all.projects, others.length + 1);
    for (const k of others) {
      const r = related.get(k) ?? { score: 0, tags: [] };
      r.score += weight;
      r.tags.push({ tag, weight });
      related.set(k, r);
    }
  }
  return {
    tags: mine.filter((t) => t.kind === 'tool' || t.kind === 'topic').sort((a, b) => b.sessions - a.sessions || a.label.localeCompare(b.label)),
    related: [...related]
      .sort(([a, x], [b, y]) => y.score - x.score || a.localeCompare(b))
      .slice(0, limit)
      .map(([k, r]) => ({ key: k, shared: r.tags.sort((a, b) => b.weight - a.weight).map((t) => t.tag) })),
  };
}
