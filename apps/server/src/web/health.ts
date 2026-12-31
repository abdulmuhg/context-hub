import { latestSyncRun, projectUploaders, type SyncRun } from '../activity.js';
import type { Db } from '../db.js';
import { pagesBehind } from '../digest-store.js';
import { projectName } from '../store.js';
import { readBackupStatus, type BackupStatus } from './backup-status.js';
import { addDays, budgetReached, formatUsd, spendBetween, utcDayStart, type Spend } from '../usage.js';
import type { WebConfig } from './routes.js';

/** One line in the Problems box, or in the notices below it. `at` is a time to show after the text. */
export interface Problem {
  kind: string;
  /** A few words for the folded line in a panel; the text and details open under it. */
  title?: string;
  text: string;
  /** The session id or project key the line is about, where there is one. */
  ref?: string;
  at?: string;
  /** Lines shown under this one, each with an optional time. */
  details?: { text: string; at?: string }[];
}

export interface Health {
  healthy: boolean;
  problems: Problem[];
  notices: Problem[];
  /**
   * One line per away computer (or set of them), with the project pages that wait for its next sync, then one
   * line per retired one. Never a problem.
   */
  away: Problem[];
  cards: {
    projects: number;
    sessions: number;
    lastSync: SyncRun | null;
    lastBackup: BackupStatus | null;
    /** Model spend for the current UTC day and for the last 30 days (today included). */
    spend: { today: Spend; month: Spend };
  };
}

/** Spec section 3.2: a summary queued this long with summaries on means the queue is backing up. */
const PENDING_SLOW_MS = 60 * 60_000;
/** No sync run reported for this long means syncing has gone quiet. */
export const SYNC_QUIET_MS = 3 * 24 * 60 * 60_000;
/**
 * A computer that has not synced for this long is away (switched off, or its owner is elsewhere).
 * Pages that only away computers can write are expected to wait, so they are not problems.
 */
const AWAY_MS = 24 * 60 * 60_000;
/**
 * A computer that says "I'm here" every hour (a collector new enough to) and has not for this long is
 * switched off. One that still says it but has not synced is on and idle.
 */
const OFF_MS = 3 * 60 * 60_000;
/** What a computer said when it left a page describes that one run; after this long it is no longer shown. */
const LEFTOVER_MS = 3 * 24 * 60 * 60_000;
/** No backup finished in this long means the backup is missing or late. */
export const BACKUP_LATE_MS = 26 * 60 * 60_000;

/** Milliseconds from `then` to `now`, or null when either is not a time we can read. */
function since(now: string, then: string): number | null {
  const a = Date.parse(now);
  const b = Date.parse(then);
  return Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
}

const olderThan = (now: string, then: string, ms: number): boolean => {
  const age = since(now, then);
  return age !== null && age > ms;
};

const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

interface DigestLine {
  ref: string;
  project: string;
  error: string | null;
  next_attempt_at: string | null;
  /** The computer's name when a computer wrote (or failed) the summary; null for the server. */
  written_by: string | null;
}

const digestLines = (db: Db, status: 'failed' | 'refused'): DigestLine[] =>
  db
    .prepare(
      `SELECT s.source || ':' || s.source_session_id AS ref, p.key AS project, d.error, d.next_attempt_at, d.written_by
       FROM digests d JOIN sessions s ON s.id = d.session_id JOIN projects p ON p.id = s.project_id
       WHERE d.status = ? ORDER BY s.id`,
    )
    .all(status) as DigestLine[];

const reason = (error: string | null): string => error ?? 'no reason was recorded';

interface Computer {
  id: number;
  label: string;
  lastSync: string | null;
  /** The last "I'm here"; null for a collector too old to send one. */
  heartbeat: string | null;
  mark: 'away' | 'retired' | null;
}

/** Why a computer is not expected to write pages now. */
export type Quiet = 'retired' | 'marked' | 'off' | 'idle' | 'away';

/** A connected computer as the Computers page and the side panel show it. */
export interface ComputerView {
  id: number;
  label: string;
  lastSync: string | null;
  heartbeat: string | null;
  mark: 'away' | 'retired' | null;
  /** Null while the computer is expected to sync soon. */
  quiet: Quiet | null;
  /** The newest of its last sync and its last "I'm here". */
  lastHeard: string | null;
}

/** Every connected (upload-token) computer that is not disconnected, most recently heard from first. */
export function listComputers(db: Db, now: string): ComputerView[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.label, (SELECT MAX(r.finished_at) FROM sync_runs r WHERE r.token_id = t.id) AS lastSync,
         t.heartbeat_at AS heartbeat, t.mark
       FROM tokens t WHERE t.scope = 'ingest' AND t.revoked_at IS NULL`,
    )
    .all() as Computer[];
  return rows
    .map((c) => ({ ...c, quiet: quietness(c, now), lastHeard: later(c.heartbeat, c.lastSync) }))
    .sort((a, b) => (b.lastHeard ?? '').localeCompare(a.lastHeard ?? '') || a.id - b.id);
}

const later = (a: string | null, b: string | null): string | null => (a === null ? b : b === null || a > b ? a : b);

/**
 * Null for a computer expected to sync soon. An owner's mark wins. A computer that says "I'm here" is off once
 * it stops, and idle while it says it without syncing for a day. One too old to say it falls back to its syncs.
 */
function quietness(c: Computer, now: string): Quiet | null {
  if (c.mark === 'retired') return 'retired';
  if (c.mark === 'away') return 'marked';
  const quietDay = c.lastSync !== null && olderThan(now, c.lastSync, AWAY_MS);
  if (c.heartbeat === null) return quietDay ? 'away' : null;
  if (olderThan(now, later(c.heartbeat, c.lastSync) as string, OFF_MS)) return 'off';
  return quietDay ? 'idle' : null;
}

const joinNames = (names: string[]): string => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The Away box line for pages that wait on these computers, all of them quiet and none retired. */
function awayLine(computers: Computer[], pages: { text: string; at?: string }[], quietOf: (c: Computer) => Quiet | null): Problem {
  const one = computers.length === 1;
  const count = `${pages.length} project page${pages.length === 1 ? '' : 's'} wait${pages.length === 1 ? 's' : ''} for ${one ? 'its next sync' : 'the next sync of any of them'}.`;
  const waits = `${pages.length} page${pages.length === 1 ? ' waits' : 's wait'}`;
  const base = { kind: 'computer-away', details: pages };
  if (!one) {
    const latest = computers.map((c) => c.lastSync).reduce(later, null);
    const names = joinNames(computers.map((c) => c.label));
    const text = `${names} are away: ${count}`;
    const title = `${names} are away, ${waits}`;
    return latest === null ? { ...base, title, text } : { ...base, title, text: `${text} Latest sync`, at: latest };
  }
  const c = computers[0]!;
  const q = quietOf(c);
  if (q === 'off') {
    return { ...base, title: `${c.label} is off, ${waits}`, text: `${c.label} is switched off: ${count} Last seen`, at: later(c.heartbeat, c.lastSync) as string };
  }
  const state = q === 'marked' ? 'is marked away' : q === 'idle' ? 'is on but has not synced for a day' : 'is away';
  const short = q === 'marked' ? 'is marked away' : q === 'idle' ? 'is not syncing' : 'is away';
  const title = `${c.label} ${short}, ${waits}`;
  const text = `${c.label} ${state}: ${count}`;
  return c.lastSync === null ? { ...base, title, text } : { ...base, title, text: `${text} Last synced`, at: c.lastSync };
}

/**
 * Everything the Overview page says about the hub's health, read from the database, the backup
 * status file and the config. All time comparisons use `now`, so the page is testable and the
 * clock the server was given is the only one that counts.
 */
export function computeHealth(db: Db, cfg: WebConfig, now: string): Health {
  const problems: Problem[] = [];

  // Each failed summary, still retrying: the session, its project, the stored reason and the next try.
  // A summary a computer gave up on has no next attempt: nothing retries it until it is asked to, so say how.
  for (const d of digestLines(db, 'failed')) {
    const head = `Summary failed for ${d.ref} in ${d.project}: ${reason(d.error).replace(/\.$/, '')}.`;
    if (d.next_attempt_at !== null) {
      problems.push({ kind: 'digest-failed', ref: d.ref, text: `${head} Next attempt`, at: d.next_attempt_at });
      continue;
    }
    const where = d.written_by === null ? 'a computer that tracks it' : d.written_by;
    problems.push({
      kind: 'digest-failed',
      ref: d.ref,
      text: `${head} It is not retried on its own: once the cause is fixed, run hub resummarize ${projectName(d.project)} on ${where}.`,
    });
  }

  // Each project page waiting to be rebuilt after a failure.
  const retries = db
    .prepare(
      `SELECT p.key AS project, r.error, r.next_attempt_at FROM state_retries r JOIN projects p ON p.id = r.project_id
       ORDER BY r.project_id`,
    )
    .all() as { project: string; error: string | null; next_attempt_at: string }[];
  for (const r of retries) {
    problems.push({
      kind: 'state-retry',
      ref: r.project,
      text: `The project page for ${r.project} could not be rebuilt: ${reason(r.error)}. Next attempt`,
      at: r.next_attempt_at,
    });
  }

  const paused = cfg.dailyBudgetUsd !== null && budgetReached(db, Math.round(cfg.dailyBudgetUsd * 1_000_000), now);
  if (paused && cfg.dailyBudgetUsd !== null) {
    problems.push({
      kind: 'budget-reached',
      text: `Summaries paused: today's model spend reached the ${formatUsd(Math.round(cfg.dailyBudgetUsd * 1_000_000))} daily limit. They resume at 00:00 UTC.`,
    });
  }

  // A session a computer still owes a summary for (after re-cleaning) is expected to wait, with or without a key.
  const pending = db.prepare("SELECT updated_at FROM digests WHERE status = 'pending' AND summary_to_follow = 0 ORDER BY updated_at").all() as { updated_at: string }[];
  if (!cfg.digestsOn) {
    // No key is normal: computers write the summaries. Only sessions that arrived without one are worth naming.
    if (pending.length > 0) {
      problems.push({
        kind: 'summaries-waiting',
        text: `${pending.length} ${pending.length === 1 ? 'session' : 'sessions'} arrived without a summary and the server has no model key. Run hub resummarize on a computer with Claude Code.`,
      });
    }
  } else if (!paused && pending.some((p) => olderThan(now, p.updated_at, PENDING_SLOW_MS))) {
    // While the daily limit holds them, waiting summaries are expected and already explained.
    problems.push({
      kind: 'digests-backing-up',
      text: 'Summaries are backing up: a summary has been waiting for more than an hour.',
    });
  }

  // Each project page that is behind, with what the computers last said about it. A computer's
  // report from before the page fell behind is about an earlier gap, so it is not used.
  const lastSkip = db.prepare(
    `SELECT k.token_id AS tokenId, COALESCE(t.label, 'a computer') AS actor, k.reason, k.at FROM page_skips k LEFT JOIN tokens t ON t.id = k.token_id
     WHERE k.project_key = ? AND (? IS NULL OR k.at >= ?) ORDER BY k.at DESC LIMIT 1`,
  );
  const computer = db.prepare(
    `SELECT t.id, t.label, (SELECT MAX(r.finished_at) FROM sync_runs r WHERE r.token_id = t.id) AS lastSync,
       t.heartbeat_at AS heartbeat, t.mark
     FROM tokens t WHERE t.id = ? AND t.revoked_at IS NULL`,
  );
  const quietOf = (c: Computer): Quiet | null => quietness(c, now);
  // Pages that wait only on quiet computers, grouped by those computers so one line covers them all.
  const waiting = new Map<string, { computers: Computer[]; pages: { text: string; at?: string }[] }>();
  const retired = new Map<string, { computers: Computer[]; pages: number }>();
  const keyOf = (list: Computer[]): string =>
    list
      .map((c) => c.id)
      .sort((a, b) => a - b)
      .join(',');
  for (const page of pagesBehind(db)) {
    const found = lastSkip.get(page.key, page.since, page.since) as { tokenId: number; actor: string; reason: string; at: string } | undefined;
    // An old note still says which computer claimed the page, but its reason is no longer shown.
    const skip = found !== undefined && !olderThan(now, found.at, LEFTOVER_MS) ? found : undefined;
    const uploaders = projectUploaders(db, page.key)
      .map((u) => computer.get(u.id) as Computer | undefined)
      .filter((c): c is Computer => c !== undefined);
    const skipper = found === undefined ? undefined : (computer.get(found.tokenId) as Computer | undefined);
    const writers = skipper === undefined || uploaders.some((u) => u.id === skipper.id) ? uploaders : [...uploaders, skipper];
    const left = skip === undefined ? '' : `${skip.actor} left it at its last sync: ${skip.reason.replace(/\.$/, '')}.`;
    if (writers.length > 0 && writers.every((w) => quietOf(w) !== null)) {
      const shown = writers.filter((w) => quietOf(w) !== 'retired');
      if (shown.length === 0) {
        const group = retired.get(keyOf(writers)) ?? { computers: writers, pages: 0 };
        group.pages++;
        retired.set(keyOf(writers), group);
        continue;
      }
      const group = waiting.get(keyOf(shown)) ?? { computers: shown, pages: [] };
      const text = skip === undefined ? projectName(page.key) : `${projectName(page.key)}: ${left}`;
      const behind = skip === undefined ? ', behind since' : ' Behind since';
      group.pages.push(page.since === null ? { text } : { text: `${text}${behind}`, at: page.since });
      waiting.set(keyOf(shown), group);
      continue;
    }
    // With no report, name the computers that upload this project: one of them writes the page on its next sync.
    const named = skip === undefined ? uploaders : [];
    const why =
      skip !== undefined
        ? `The project page for ${page.key} is waiting for an update. ${left}`
        : named.length === 0
          ? `The project page for ${page.key} is waiting for the next sync of a computer that tracks it.`
          : `The project page for ${page.key} is waiting for the next sync of ${named.length === 1 ? 'the computer' : 'one of the computers'} that upload${named.length === 1 ? 's' : ''} its sessions.`;
    problems.push({
      kind: 'pages-behind',
      title: `${projectName(page.key)} page is out of date`,
      ref: page.key,
      ...(page.since === null ? { text: why } : { text: `${why} Behind since`, at: page.since }),
      ...(named.length === 0
        ? {}
        : {
            details: named.map((u) =>
              u.lastSync === null ? { text: `${u.label}: no sync reported yet` } : { text: `${u.label}, last synced`, at: u.lastSync },
            ),
          }),
    });
  }
  const away: Problem[] = [
    ...[...waiting.values()].map(({ computers, pages }) => awayLine(computers, pages, quietOf)),
    ...[...retired.values()].map(({ computers, pages }) => {
      const names = joinNames(computers.map((c) => c.label));
      const count = `${pages} project page${pages === 1 ? '' : 's'}`;
      return {
        kind: 'computer-retired',
        text: `${names} ${computers.length === 1 ? 'is' : 'are'} retired: ${count} hidden until ${computers.length === 1 ? 'it syncs' : 'one of them syncs'} again.`,
      };
    }),
  ];

  const lastSync = latestSyncRun(db);
  if (lastSync === null) {
    // A hub that has only just started has had no chance to hear from the PC yet.
    if (olderThan(now, cfg.startedAt, SYNC_QUIET_MS)) {
      problems.push({ kind: 'sync-quiet', text: 'Sync is quiet: no sync run has ever been reported.' });
    }
  } else if (lastSync.errors > 0) {
    problems.push({
      kind: 'sync-failing',
      text: `Sync is failing: the last reported run ended with ${lastSync.errors} error${lastSync.errors === 1 ? '' : 's'}, at`,
      at: lastSync.finishedAt,
    });
  } else if (olderThan(now, lastSync.finishedAt, SYNC_QUIET_MS)) {
    problems.push({
      kind: 'sync-quiet',
      text: 'Sync is quiet: no sync run has been reported for more than three days. The last one finished',
      at: lastSync.finishedAt,
    });
  }

  const lastBackup = readBackupStatus(cfg.backupStatusPath);
  if (lastBackup === null) {
    // Missing is not a failure until a nightly run should have written the file.
    if (olderThan(now, cfg.startedAt, BACKUP_LATE_MS)) {
      problems.push({ kind: 'backup-missing', text: 'No backup status has been written since this server started.' });
    }
  } else {
    if (olderThan(now, lastBackup.finished_at, BACKUP_LATE_MS)) {
      problems.push({
        kind: 'backup-late',
        text: 'The backup is late: the last run finished more than 26 hours ago, at',
        at: lastBackup.finished_at,
      });
    }
    if (!lastBackup.local_ok) {
      problems.push({ kind: 'backup-failed', text: 'The last backup run failed. It finished', at: lastBackup.finished_at });
    }
    if (lastBackup.offsite_configured && lastBackup.offsite_ok === false) {
      problems.push({
        kind: 'backup-offsite',
        text: 'The last backup did not reach off-site storage. It finished',
        at: lastBackup.finished_at,
      });
    }
  }

  // Refused summaries are shown but never counted: nothing on the page can clear them, and a
  // status that never goes green teaches the owner to ignore it (spec 3.2).
  const notices: Problem[] = digestLines(db, 'refused').map((d) => ({
    kind: 'digest-refused',
    ref: d.ref,
    text: `Summary refused for ${d.ref} in ${d.project}: ${reason(d.error)}`,
  }));

  return {
    healthy: problems.length === 0,
    problems,
    notices,
    away,
    cards: {
      projects: count(db, 'projects'),
      sessions: (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE source <> 'doc'").get() as { n: number }).n,
      lastSync,
      lastBackup,
      spend: {
        today: spendBetween(db, utcDayStart(now), addDays(utcDayStart(now), 1)),
        month: spendBetween(db, addDays(utcDayStart(now), -29), addDays(utcDayStart(now), 1)),
      },
    },
  };
}
