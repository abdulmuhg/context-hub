import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordUploader } from '../src/activity.js';
import { markComputer } from '../src/devices.js';
import { openDb, type Db } from '../src/db.js';
import { failDigest, failState, markDigestPending, refuseDigest, saveProjectState } from '../src/digest-store.js';
import { readBackupStatus, type BackupStatus } from '../src/web/backup-status.js';
import { recordUsage } from '../src/usage.js';
import { computeHealth } from '../src/web/health.js';
import type { WebConfig } from '../src/web/routes.js';

const NOW = '2026-10-20T12:00:00.000Z';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString();

let db: Db;
let dir: string;
let statusPath: string;

/** Inserts a project and a session row directly, as the digest-store tests do. */
function addSession(id: string, project = 'local:alpha'): number {
  db.prepare('INSERT INTO projects(key, name, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').run(project, project, ago(DAY));
  const projectId = (db.prepare('SELECT id FROM projects WHERE key = ?').get(project) as { id: number }).id;
  const info = db
    .prepare(
      `INSERT INTO sessions(source, source_session_id, project_id, parent, title, last_activity_at, content_hash, synced_at)
       VALUES ('claude-code', ?, ?, NULL, ?, ?, 'h1', ?)`,
    )
    .run(id, projectId, `title ${id}`, ago(DAY), ago(DAY));
  return Number(info.lastInsertRowid);
}

const projectId = (key = 'local:alpha') => (db.prepare('SELECT id FROM projects WHERE key = ?').get(key) as { id: number }).id;

const addSyncRun = (over: { finishedAt?: string; uploaded?: number; errors?: number } = {}): void => {
  db.prepare('INSERT INTO sync_runs(token_id, finished_at, uploaded, unchanged, errors, received_at) VALUES (1, ?, ?, 205, ?, ?)').run(
    over.finishedAt ?? ago(HOUR),
    over.uploaded ?? 2,
    over.errors ?? 0,
    over.finishedAt ?? ago(HOUR),
  );
};

const GOOD_STATUS: BackupStatus = {
  finished_at: ago(2 * HOUR),
  local_ok: true,
  size_bytes: 1024,
  offsite_configured: true,
  offsite_ok: true,
};

const writeStatus = (over: Partial<BackupStatus> = {}): void => {
  writeFileSync(statusPath, JSON.stringify({ ...GOOD_STATUS, ...over }), 'utf8');
};

const cfg = (over: Partial<WebConfig> = {}): WebConfig => ({
  imageTag: 'abc1234',
  startedAt: ago(HOUR),
  digestsOn: true,
  backupStatusPath: statusPath,
  secureCookies: false,
  publicOrigin: null,
  dailyBudgetUsd: null,
  landing: false,
  ...over,
});

/**
 * The healthy starting point every rule's test changes one thing in: one summarised session, one
 * summary queued ten minutes ago, a clean sync run an hour old and a fresh backup status.
 */
beforeEach(() => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'hub-backup-'));
  statusPath = join(dir, 'context-hub.json');
  const done = addSession('ok1');
  markDigestPending(db, done, ago(DAY));
  db.prepare("UPDATE digests SET status = 'ok', text = 'x' WHERE session_id = ?").run(done);
  markDigestPending(db, addSession('pend'), ago(10 * 60_000));
  saveProjectState(db, projectId(), { summary: 's', body: 'b', model: 'm' }, ago(DAY), true);
  addSyncRun();
  writeStatus();
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const kinds = (h: ReturnType<typeof computeHealth>) => h.problems.map((p) => p.kind);

describe('the healthy fixture', () => {
  it('reports no problems and fills the cards', () => {
    const h = computeHealth(db, cfg(), NOW);
    expect(h.problems).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(h.healthy).toBe(true);
    expect(h.cards.projects).toBe(1);
    expect(h.cards.sessions).toBe(2);
    expect(h.cards.lastSync).toMatchObject({ uploaded: 2, errors: 0, finishedAt: ago(HOUR) });
    expect(h.cards.lastBackup).toEqual(GOOD_STATUS);
  });

  it('leaves documents out of the sessions card', () => {
    db.prepare(
      `INSERT INTO sessions(source, source_session_id, project_id, parent, title, last_activity_at, content_hash, synced_at)
       VALUES ('doc', 'local:alpha#kb/INDEX.md', ?, NULL, 'Index', ?, 'h1', ?)`,
    ).run(projectId(), ago(DAY), ago(DAY));
    expect(computeHealth(db, cfg(), NOW).cards.sessions).toBe(2);
  });
});

describe('problem rules', () => {
  it('lists every failed summary with its session, project, reason and next attempt', () => {
    const id = db.prepare("SELECT session_id FROM digests WHERE status = 'pending'").get() as { session_id: number };
    const { next_attempt_at } = failDigest(db, id.session_id, 'the model timed out', NOW);
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['digest-failed']);
    const p = h.problems[0]!;
    expect(p.ref).toBe('claude-code:pend');
    expect(p.text).toContain('claude-code:pend');
    expect(p.text).toContain('local:alpha');
    expect(p.text).toContain('the model timed out');
    expect(p.at).toBe(next_attempt_at);
  });

  it('gives the step to redo a summary a computer gave up on, with no next attempt', () => {
    const id = db.prepare("SELECT session_id FROM digests WHERE status = 'pending'").get() as { session_id: number };
    db.prepare("UPDATE digests SET status = 'failed', next_attempt_at = NULL, error = 'agy reported an error: boom', written_by = 'PC' WHERE session_id = ?").run(
      id.session_id,
    );
    const p = computeHealth(db, cfg(), NOW).problems[0]!;
    expect(p.kind).toBe('digest-failed');
    expect(p.at).toBeUndefined();
    expect(p.text).not.toContain('Next attempt');
    expect(p.text).toContain('agy reported an error: boom.');
    expect(p.text).toContain('run hub resummarize alpha on PC');
  });

  it('lists one line per failed summary', () => {
    for (const r of db.prepare('SELECT session_id FROM digests').all() as { session_id: number }[]) {
      failDigest(db, r.session_id, 'boom', NOW);
    }
    expect(kinds(computeHealth(db, cfg(), NOW))).toEqual(['digest-failed', 'digest-failed']);
  });

  it('lists every project page waiting to be rebuilt, with its next attempt', () => {
    const { next_attempt_at } = failState(db, projectId(), 'the page was too long', NOW);
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['state-retry']);
    expect(h.problems[0]!.ref).toBe('local:alpha');
    expect(h.problems[0]!.text).toContain('local:alpha');
    expect(h.problems[0]!.text).toContain('the page was too long');
    expect(h.problems[0]!.at).toBe(next_attempt_at);
  });

  it('has no summaries-off notice when the server has no key and nothing is waiting', () => {
    db.prepare("UPDATE digests SET status = 'ok', text = 'x'").run();
    const h = computeHealth(db, cfg({ digestsOn: false }), NOW);
    expect(h.problems).toEqual([]);
    expect(h.healthy).toBe(true);
  });

  it('names sessions that arrived without a summary when the server has no key to write one', () => {
    const h = computeHealth(db, cfg({ digestsOn: false }), NOW);
    expect(kinds(h)).toEqual(['summaries-waiting']);
    expect(h.problems[0]!.text).toBe('1 session arrived without a summary and the server has no model key. Run hub resummarize on a computer with Claude Code.');
  });

  it('does not count a summary a computer still owes after re-cleaning', () => {
    db.prepare("UPDATE digests SET summary_to_follow = 1 WHERE status = 'pending'").run();
    expect(computeHealth(db, cfg({ digestsOn: false }), NOW).problems).toEqual([]);
  });

  describe('project pages behind', () => {
    beforeEach(() => {
      db.prepare("UPDATE digests SET saved_seq = 5 WHERE status = 'ok'").run();
      saveProjectState(db, projectId(), { summary: 's', body: 'b', model: 'm' }, NOW, true);
      db.prepare('UPDATE project_states SET digests_through = 1').run();
      db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (7, 'collector-pc', 'ingest', 'h', ?)").run(ago(DAY));
    });
    const skip = (reason: string, at: string) =>
      db.prepare('INSERT INTO page_skips(token_id, project_key, reason, at) VALUES (7, ?, ?, ?)').run('local:alpha', reason, at);

    it('names the project and when it fell behind', () => {
      const h = computeHealth(db, cfg(), NOW);
      expect(kinds(h)).toEqual(['pages-behind']);
      expect(h.problems[0]).toEqual({
        kind: 'pages-behind',
        title: 'alpha page is out of date',
        ref: 'local:alpha',
        text: 'The project page for local:alpha is waiting for the next sync of a computer that tracks it. Behind since',
        at: ago(DAY),
      });
    });

    it('says which computer left it, and why', () => {
      skip('Claude usage limit reached (resets 14:00)', ago(HOUR));
      expect(computeHealth(db, cfg(), NOW).problems[0]!.text).toBe(
        'The project page for local:alpha is waiting for an update. collector-pc left it at its last sync: Claude usage limit reached (resets 14:00). Behind since',
      );
    });

    it('names the computers that upload the project, latest sync first, leaving out revoked ones', () => {
      db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (8, 'macbook', 'ingest', 'h8', ?)").run(ago(DAY));
      db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at, revoked_at) VALUES (9, 'old-pc', 'ingest', 'h9', ?, ?)").run(ago(DAY), ago(HOUR));
      for (const id of [7, 8, 9]) recordUploader(db, 'local:alpha', id, ago(HOUR));
      db.prepare('INSERT INTO sync_runs(token_id, finished_at, uploaded, unchanged, errors, received_at) VALUES (7, ?, 0, 0, 0, ?)').run(ago(2 * HOUR), ago(2 * HOUR));
      const p = computeHealth(db, cfg(), NOW).problems[0]!;
      expect(p.text).toBe('The project page for local:alpha is waiting for the next sync of one of the computers that upload its sessions. Behind since');
      expect(p.details).toEqual([{ text: 'collector-pc, last synced', at: ago(2 * HOUR) }, { text: 'macbook: no sync reported yet' }]);
    });

    it('ignores a report from before the page fell behind', () => {
      skip('Claude usage limit reached', ago(2 * DAY));
      expect(computeHealth(db, cfg(), NOW).problems[0]!.text).toMatch(/waiting for the next sync of a computer that tracks it/);
    });

    describe('on computers that are away', () => {
      const synced = (tokenId: number, at: string) =>
        db.prepare('INSERT INTO sync_runs(token_id, finished_at, uploaded, unchanged, errors, received_at) VALUES (?, ?, 0, 0, 0, ?)').run(tokenId, at, at);
      const behind = (project: string) => {
        const id = addSession(`s-${project}`, project);
        markDigestPending(db, id, ago(DAY));
        db.prepare("UPDATE digests SET status = 'ok', text = 'x', saved_seq = 5 WHERE session_id = ?").run(id);
      };

      it('lists a page that waits only on a computer away for more than a day under that computer, not as a problem', () => {
        recordUploader(db, 'local:alpha', 7, ago(3 * DAY));
        synced(7, ago(2 * DAY));
        const h = computeHealth(db, cfg(), NOW);
        expect(h.problems).toEqual([]);
        expect(h.healthy).toBe(true);
        expect(h.away).toEqual([
          {
            kind: 'computer-away',
            title: 'collector-pc is away, 1 page waits',
            text: 'collector-pc is away: 1 project page waits for its next sync. Last synced',
            at: ago(2 * DAY),
            details: [{ text: 'alpha, behind since', at: ago(DAY) }],
          },
        ]);
      });

      it('gives one line per away computer, however many pages wait on it', () => {
        db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (8, 'macbook', 'ingest', 'h8', ?)").run(ago(DAY));
        for (const project of ['local:beta', 'local:gamma']) behind(project);
        behind('local:delta');
        for (const project of ['local:alpha', 'local:beta', 'local:gamma']) recordUploader(db, project, 7, ago(3 * DAY));
        recordUploader(db, 'local:delta', 8, ago(5 * DAY));
        synced(7, ago(2 * DAY));
        synced(8, ago(4 * DAY));
        const h = computeHealth(db, cfg(), NOW);
        expect(h.problems).toEqual([]);
        expect(h.away.map((a) => a.text)).toEqual([
          'collector-pc is away: 3 project pages wait for its next sync. Last synced',
          'macbook is away: 1 project page waits for its next sync. Last synced',
        ]);
        expect(h.away[0]!.details!.map((d) => d.text)).toEqual([
          'alpha, behind since',
          'beta, behind since',
          'gamma, behind since',
        ]);
      });

      it('keeps what an away computer said when it left the page', () => {
        db.prepare("UPDATE digests SET updated_at = ? WHERE status = 'ok'").run(ago(3 * DAY));
        synced(7, ago(2 * DAY));
        skip('Antigravity usage limit reached', ago(2 * DAY));
        const h = computeHealth(db, cfg(), NOW);
        expect(h.problems).toEqual([]);
        expect(h.away[0]!.details).toEqual([
          { text: 'alpha: collector-pc left it at its last sync: Antigravity usage limit reached. Behind since', at: ago(3 * DAY) },
        ]);
      });

      it('names every away computer when the page waits on any of them', () => {
        db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (8, 'macbook', 'ingest', 'h8', ?)").run(ago(DAY));
        for (const id of [7, 8]) recordUploader(db, 'local:alpha', id, ago(5 * DAY));
        synced(7, ago(2 * DAY));
        synced(8, ago(4 * DAY));
        expect(computeHealth(db, cfg(), NOW).away).toEqual([
          {
            kind: 'computer-away',
            title: 'collector-pc and macbook are away, 1 page waits',
            text: 'collector-pc and macbook are away: 1 project page waits for the next sync of any of them. Latest sync',
            at: ago(2 * DAY),
            details: [{ text: 'alpha, behind since', at: ago(DAY) }],
          },
        ]);
      });

      it('still counts the page as a problem while any computer that writes it synced within the day', () => {
        db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (8, 'macbook', 'ingest', 'h8', ?)").run(ago(DAY));
        for (const id of [7, 8]) recordUploader(db, 'local:alpha', id, ago(5 * DAY));
        synced(7, ago(2 * DAY));
        synced(8, ago(2 * HOUR));
        const h = computeHealth(db, cfg(), NOW);
        expect(kinds(h)).toEqual(['pages-behind']);
        expect(h.away).toEqual([]);
      });

      it('still counts a page left by a computer that synced within the day', () => {
        synced(7, ago(HOUR));
        skip('Claude usage limit reached', ago(HOUR));
        expect(kinds(computeHealth(db, cfg(), NOW))).toEqual(['pages-behind']);
      });

      describe("with a computer that says I'm here", () => {
        const heartbeat = (tokenId: number, at: string) => db.prepare('UPDATE tokens SET heartbeat_at = ? WHERE id = ?').run(at, tokenId);
        beforeEach(() => recordUploader(db, 'local:alpha', 7, ago(3 * DAY)));

        it('calls it switched off once it stops, even within a day of its last sync', () => {
          synced(7, ago(5 * HOUR));
          heartbeat(7, ago(4 * HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems).toEqual([]);
          expect(h.away).toEqual([
            {
              kind: 'computer-away',
              title: 'collector-pc is off, 1 page waits',
              text: 'collector-pc is switched off: 1 project page waits for its next sync. Last seen',
              at: ago(4 * HOUR),
              details: [{ text: 'alpha, behind since', at: ago(DAY) }],
            },
          ]);
        });

        it('calls it on but idle while it still says so without syncing for a day', () => {
          synced(7, ago(2 * DAY));
          heartbeat(7, ago(HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems).toEqual([]);
          expect(h.away.map((a) => [a.text, a.at])).toEqual([
            ['collector-pc is on but has not synced for a day: 1 project page waits for its next sync. Last synced', ago(2 * DAY)],
          ]);
        });

        it('still counts the page while the computer is on and synced within the day', () => {
          synced(7, ago(2 * HOUR));
          heartbeat(7, ago(HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(kinds(h)).toEqual(['pages-behind']);
          expect(h.away).toEqual([]);
        });
      });

      describe("with the owner's mark", () => {
        beforeEach(() => recordUploader(db, 'local:alpha', 7, ago(3 * DAY)));

        it('lists a computer marked away in the Away box, whenever it last synced', () => {
          synced(7, ago(HOUR));
          markComputer(db, 7, 'away', ago(HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems).toEqual([]);
          expect(h.away.map((a) => [a.text, a.at])).toEqual([
            ['collector-pc is marked away: 1 project page waits for its next sync. Last synced', ago(HOUR)],
          ]);
        });

        it('takes a computer that never synced out of the problems once it is marked away', () => {
          markComputer(db, 7, 'away', ago(HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems).toEqual([]);
          expect(h.away[0]!.text).toBe('collector-pc is marked away: 1 project page waits for its next sync.');
          expect(h.away[0]!.at).toBeUndefined();
        });

        it('hides the pages of a retired computer behind one line', () => {
          behind('local:beta');
          recordUploader(db, 'local:beta', 7, ago(3 * DAY));
          synced(7, ago(HOUR));
          markComputer(db, 7, 'retired', ago(HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems).toEqual([]);
          expect(h.healthy).toBe(true);
          expect(h.away).toEqual([{ kind: 'computer-retired', text: 'collector-pc is retired: 2 project pages hidden until it syncs again.' }]);
        });

        it('names only the away computer when a page waits on it and a retired one', () => {
          db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (8, 'macbook', 'ingest', 'h8', ?)").run(ago(DAY));
          recordUploader(db, 'local:alpha', 8, ago(3 * DAY));
          synced(8, ago(2 * DAY));
          markComputer(db, 7, 'retired', ago(HOUR));
          expect(computeHealth(db, cfg(), NOW).away.map((a) => a.text)).toEqual([
            'macbook is away: 1 project page waits for its next sync. Last synced',
          ]);
        });

        it('counts the page again when another computer that writes it is active', () => {
          db.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (8, 'macbook', 'ingest', 'h8', ?)").run(ago(DAY));
          recordUploader(db, 'local:alpha', 8, ago(3 * DAY));
          synced(8, ago(HOUR));
          markComputer(db, 7, 'retired', ago(HOUR));
          const h = computeHealth(db, cfg(), NOW);
          expect(kinds(h)).toEqual(['pages-behind']);
          expect(h.away).toEqual([]);
        });
      });

      describe('with an old note about the page', () => {
        beforeEach(() => db.prepare("UPDATE digests SET updated_at = ? WHERE status = 'ok'").run(ago(6 * DAY)));

        it('drops the reason a computer gave more than three days ago', () => {
          synced(7, ago(HOUR));
          skip('Antigravity usage limit reached', ago(4 * DAY));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems[0]!.text).toBe('The project page for local:alpha is waiting for the next sync of a computer that tracks it. Behind since');
        });

        it('still files the page under the away computer that left it, without the old reason', () => {
          synced(7, ago(2 * DAY));
          skip('Antigravity usage limit reached', ago(4 * DAY));
          const h = computeHealth(db, cfg(), NOW);
          expect(h.problems).toEqual([]);
          expect(h.away[0]!.details).toEqual([{ text: 'alpha, behind since', at: ago(6 * DAY) }]);
        });
      });
    });
  });

  it('says summaries are backing up when one has been pending for more than an hour', () => {
    db.prepare("UPDATE digests SET updated_at = ? WHERE status = 'pending'").run(ago(2 * HOUR));
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['digests-backing-up']);
    expect(h.problems[0]!.text).toMatch(/backing up/i);
  });

  it('does not also say backing up while the daily limit holds summaries', () => {
    db.prepare("UPDATE digests SET updated_at = ? WHERE status = 'pending'").run(ago(2 * HOUR));
    recordUsage(db, { model: 'claude-haiku-5-5', kind: 'digest', project: 'p', input_tokens: 100_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, ago(HOUR));
    expect(kinds(computeHealth(db, cfg({ dailyBudgetUsd: 0.01 }), NOW))).toEqual(['budget-reached']);
  });

  it('says sync is failing when the last reported run ended with errors', () => {
    db.prepare('UPDATE sync_runs SET errors = 3').run();
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['sync-failing']);
    expect(h.problems[0]!.text).toContain('3');
  });

  it('says sync has gone quiet when the last run is more than three days old', () => {
    db.prepare('UPDATE sync_runs SET finished_at = ?').run(ago(4 * DAY));
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['sync-quiet']);
    expect(h.problems[0]!.at).toBe(ago(4 * DAY));
  });

  it('counts no report at all once the server has been up for more than three days', () => {
    db.prepare('DELETE FROM sync_runs').run();
    // No report and a server that started an hour ago is not yet a problem.
    expect(computeHealth(db, cfg(), NOW).problems).toEqual([]);
    const h = computeHealth(db, cfg({ startedAt: ago(4 * DAY) }), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['sync-quiet']);
    expect(h.cards.lastSync).toBe(null);
  });

  it('counts a missing backup status only once the server has been up for more than 26 hours', () => {
    // A hub that started an hour ago has simply not seen a backup run yet.
    const young = computeHealth(db, cfg({ backupStatusPath: null }), NOW);
    expect(young.problems).toEqual([]);
    expect(young.cards.lastBackup).toBe(null);
    const h = computeHealth(db, cfg({ backupStatusPath: null, startedAt: ago(30 * HOUR) }), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['backup-missing']);
  });

  it('says the backup is late when the last one is more than 26 hours old', () => {
    writeStatus({ finished_at: ago(27 * HOUR) });
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['backup-late']);
    expect(h.problems[0]!.at).toBe(ago(27 * HOUR));
  });

  it('says the backup failed when the local run did not succeed', () => {
    writeStatus({ local_ok: false });
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['backup-failed']);
  });

  it('says the backup did not reach off-site storage when off-site storage is configured', () => {
    writeStatus({ offsite_ok: false });
    const h = computeHealth(db, cfg(), NOW);
    expect(h.healthy).toBe(false);
    expect(kinds(h)).toEqual(['backup-offsite']);
    expect(h.problems[0]!.text).toMatch(/off-site/i);
  });

  it('ignores a failed off-site upload when off-site storage is not configured', () => {
    writeStatus({ offsite_configured: false, offsite_ok: null });
    expect(computeHealth(db, cfg(), NOW).problems).toEqual([]);
  });
});

describe('refused summaries', () => {
  it('are a notice, not a problem, and keep the status healthy', () => {
    const id = db.prepare("SELECT session_id FROM digests WHERE status = 'pending'").get() as { session_id: number };
    refuseDigest(db, id.session_id, 'the transcript holds secrets', NOW);
    const h = computeHealth(db, cfg(), NOW);
    expect(h.problems).toEqual([]);
    expect(h.healthy).toBe(true);
    expect(h.notices.map((n) => n.kind)).toEqual(['digest-refused']);
    expect(h.notices[0]!.ref).toBe('claude-code:pend');
    expect(h.notices[0]!.text).toContain('the transcript holds secrets');
  });
});

describe('readBackupStatus', () => {
  it('reads a valid file', () => {
    expect(readBackupStatus(statusPath)).toEqual(GOOD_STATUS);
  });

  it('returns null without a path', () => {
    expect(readBackupStatus(null)).toBe(null);
  });

  it('returns null for a missing file', () => {
    expect(readBackupStatus(join(dir, 'nope.json'))).toBe(null);
  });

  it('returns null for invalid JSON', () => {
    writeFileSync(statusPath, '{not json', 'utf8');
    expect(readBackupStatus(statusPath)).toBe(null);
  });

  it('returns null when a field has the wrong shape', () => {
    for (const bad of [
      { finished_at: 42 },
      { finished_at: 'not a time' },
      { local_ok: 'yes' },
      { size_bytes: 'big' },
      { offsite_configured: null },
      { offsite_ok: 'maybe' },
    ]) {
      writeFileSync(statusPath, JSON.stringify({ ...GOOD_STATUS, ...bad }), 'utf8');
      expect(readBackupStatus(statusPath)).toBe(null);
    }
  });

  it('accepts a null size and an unconfigured off-site target', () => {
    writeStatus({ size_bytes: null, offsite_configured: false, offsite_ok: null });
    expect(readBackupStatus(statusPath)).toMatchObject({ size_bytes: null, offsite_configured: false, offsite_ok: null });
  });
});

describe('the model spend card', () => {
  const call = (at: string, over: Partial<Parameters<typeof recordUsage>[1]> = {}) =>
    recordUsage(db, { model: 'claude-haiku-5-5', kind: 'digest', project: 'p', input_tokens: 10_000, output_tokens: 1_000, cache_read_tokens: 0, cache_write_tokens: 0, ...over }, at);

  it('counts today (UTC) apart from the 30 days, which include today', () => {
    call('2026-10-19T23:59:00.000Z'); // yesterday
    call('2026-10-20T00:00:00.000Z');
    call('2026-10-20T09:00:00.000Z');
    call('2026-09-20T09:00:00.000Z'); // 30 days back: outside the window
    const { spend } = computeHealth(db, cfg(), NOW).cards;
    // 10,000 x $0.10/M + 1,000 x $0.50/M = $0.0015 per call
    expect(spend.today).toMatchObject({ calls: 2, micro_usd: 3000 });
    expect(spend.month).toMatchObject({ calls: 3, micro_usd: 4500 });
  });

  it('is all zeros with no rows', () => {
    const { spend } = computeHealth(db, cfg(), NOW).cards;
    expect(spend.today.calls).toBe(0);
    expect(spend.month.calls).toBe(0);
  });
});

describe('the daily limit', () => {
  const spendMicro = (at: string, input: number) =>
    recordUsage(db, { model: 'claude-haiku-5-5', kind: 'digest', project: 'p', input_tokens: input, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, at);

  it('shows the paused problem only while the spend of today is at the limit', () => {
    spendMicro('2026-10-20T01:00:00.000Z', 100_000); // $0.01 today
    spendMicro('2026-10-19T01:00:00.000Z', 10_000_000); // a big day yesterday does not count
    expect(computeHealth(db, cfg({ dailyBudgetUsd: 0.02 }), NOW).problems.map((p) => p.kind)).not.toContain('budget-reached');
    const h = computeHealth(db, cfg({ dailyBudgetUsd: 0.01 }), NOW);
    expect(h.healthy).toBe(false);
    expect(h.problems.find((p) => p.kind === 'budget-reached')!.text).toBe(
      "Summaries paused: today's model spend reached the $0.01 daily limit. They resume at 00:00 UTC.",
    );
    expect(computeHealth(db, cfg({ dailyBudgetUsd: 0.01 }), '2026-10-21T00:00:00.000Z').problems.map((p) => p.kind)).not.toContain('budget-reached');
  });

  it('says nothing without a limit', () => {
    spendMicro('2026-10-20T01:00:00.000Z', 100_000_000);
    expect(computeHealth(db, cfg(), NOW).problems).toEqual([]);
  });
});
