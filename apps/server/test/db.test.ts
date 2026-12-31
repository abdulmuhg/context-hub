import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb, SCHEMA_VERSION, type Db } from '../src/db.js';
import { projectsNeedingPage } from '../src/digest-store.js';

function unmigrate19(db: Db): void {
  db.exec('DROP TABLE work_projects');
}

function unmigrate18(db: Db): void {
  unmigrate19(db);
  db.exec('DROP VIEW shown_tags; DROP TABLE tag_words; DROP TABLE session_tagged; DROP TABLE session_tags; DROP TABLE tags;');
}

function unmigrate17(db: Db): void {
  unmigrate18(db);
  db.exec('DROP TABLE project_merges');
}

function unmigrate16(db: Db): void {
  unmigrate17(db);
  for (const c of ['label', 'client_info']) db.exec(`ALTER TABLE oauth_grants DROP COLUMN ${c}`);
}

function unmigrate15(db: Db): void {
  unmigrate16(db);
  for (const c of ['heartbeat_at', 'mark', 'marked_at']) db.exec(`ALTER TABLE tokens DROP COLUMN ${c}`);
}

/** Undoes migration 14 (the waitlist), for the same rewinds. */
function unmigrate14(db: Db): void {
  unmigrate15(db);
  db.exec('DROP TABLE waitlist');
}

/** Undoes migrations 13 and 14, for a test that rewinds to an earlier version and runs the later ones again. */
function unmigrate13(db: Db): void {
  unmigrate14(db);
  db.exec('ALTER TABLE activity DROP COLUMN trigger');
}

/** Puts a fresh database back to how migration 8 left it, so the later migrations run again. */
function unmigrate9(db: Db): void {
  unmigrate13(db);
  db.exec('DROP TABLE project_uploaders');
  db.exec('DROP TABLE page_skips');
  db.exec('DROP TABLE server_page_queue');
  for (const c of ['written_by', 'summary_to_follow', 'saved_seq']) db.exec(`ALTER TABLE digests DROP COLUMN ${c}`);
  for (const c of ['version', 'digests_through', 'written_by']) db.exec(`ALTER TABLE project_states DROP COLUMN ${c}`);
}

const tables = (db: ReturnType<typeof openDb>) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe('openDb', () => {
  it('creates every table and records the schema version', () => {
    const db = openDb(':memory:');
    expect(tables(db)).toEqual(expect.arrayContaining(['messages', 'projects', 'search_index', 'sessions', 'tokens']));
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('has full-text search available', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO search_index(body, kind, session_id, seq) VALUES ('hello world', 'message', 1, 0)").run();
    const hit = db.prepare("SELECT session_id FROM search_index WHERE search_index MATCH '\"hello\"'").get();
    expect(hit).toEqual({ session_id: 1 });
  });

  it('enforces foreign keys', () => {
    const db = openDb(':memory:');
    expect(() =>
      db.prepare("INSERT INTO messages(session_id, seq, role, kind) VALUES (999, 0, 'user', 'text')").run(),
    ).toThrow(/FOREIGN KEY/);
  });

  it('can be opened twice on the same file without losing data or re-running migrations', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const first = openDb(path);
    first.prepare("INSERT INTO projects(key, name, created_at) VALUES ('local:a', 'a', '2026-10-11T00:00:00Z')").run();
    first.close();
    const second = openDb(path);
    expect(second.prepare('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 1 });
    second.close();
  });
});

describe('migration 4', () => {
  it('is at least schema version 4 and creates the OAuth tables', () => {
    const db = openDb(':memory:');
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(4);
    expect(tables(db)).toEqual(
      expect.arrayContaining(['oauth_clients', 'connect_codes', 'oauth_grants', 'oauth_codes', 'oauth_tokens']),
    );
  });
});

describe('migration 5', () => {
  it('creates the dashboard tables', () => {
    const db = openDb(':memory:');
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
    expect(tables(db)).toEqual(expect.arrayContaining(['activity', 'sync_runs', 'web_sessions']));
  });
});

describe('migration 6', () => {
  it('gives connect_codes a purpose', () => {
    const db = openDb(':memory:');
    const cols = (db.prepare('PRAGMA table_info(connect_codes)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('purpose');
  });
});

describe('migration 7', () => {
  it('is schema version 7 and drops "your PC" from saved activity', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    old.exec('DROP TABLE model_usage');
    unmigrate9(old);
    old.pragma('user_version = 6');
    const add = old.prepare("INSERT INTO activity(at, direction, action, actor) VALUES ('2026-10-21T00:00:00Z', 'in', 'sync', ?)");
    for (const actor of ['your PC (abdulmuhg-macOS)', 'your PC', 'claude.ai']) add.run(actor);
    old.close();
    const db = openDb(path);
    expect((db.prepare('SELECT actor FROM activity ORDER BY id').all() as { actor: string }[]).map((r) => r.actor)).toEqual([
      'abdulmuhg-macOS',
      'a computer',
      'claude.ai',
    ]);
    db.close();
  });
});

describe('migration 8', () => {
  it('is schema version 8 and creates model_usage', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    const db = openDb(':memory:');
    expect(tables(db)).toContain('model_usage');
    const cols = (db.prepare('PRAGMA table_info(model_usage)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(['id', 'at', 'model', 'kind', 'project_key', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost_micro_usd']);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'model_usage_at'").get()).toBeDefined();
  });
});

describe('migration 9', () => {
  it('keeps existing pages up to date', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    old.prepare("INSERT INTO projects(key, name, created_at) VALUES ('p', 'p', 'x')").run();
    old.prepare(
      "INSERT INTO sessions(source, source_session_id, project_id, title, last_activity_at, content_hash, synced_at) VALUES ('claude-code', 's', 1, 't', 'x', 'h', 'x')",
    ).run();
    old.prepare("INSERT INTO digests(session_id, status, source_hash, model, body, text, updated_at) VALUES (1, 'ok', 'h', 'm', '{}', 't', 'x')").run();
    old.prepare("INSERT INTO project_states(project_id, summary, body, model, updated_at, rebuilt_at, dirty) VALUES (1, 's', 'b', 'm', 'x', 'x', 0)").run();
    unmigrate9(old);
    old.pragma('user_version = 8');
    old.close();
    const db = openDb(path);
    expect(projectsNeedingPage(db)).toEqual([]);
    expect(db.prepare('SELECT version, digests_through FROM project_states').get()).toEqual({ version: 1, digests_through: 0 });
    db.close();
  });
});

describe('migration 12', () => {
  it('gives each search row an id inside its session and drops rows of sessions that are gone', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    old.prepare("INSERT INTO projects(key, name, created_at) VALUES ('p', 'p', 'x')").run();
    const session = old.prepare("INSERT INTO sessions(id, source, source_session_id, project_id, title, content_hash, synced_at) VALUES (?, 'claude-code', ?, 1, 't', 'h', 'x')");
    session.run(1, 's1');
    session.run(2, 's2');
    old.exec('DROP TABLE search_index');
    old.exec("CREATE VIRTUAL TABLE search_index USING fts5(body, kind UNINDEXED, session_id UNINDEXED, seq UNINDEXED, tokenize = 'unicode61')");
    const row = old.prepare('INSERT INTO search_index(body, kind, session_id, seq) VALUES (?, ?, ?, ?)');
    row.run('second title', 'title', 2, -1);
    row.run('first title', 'title', 1, -1);
    row.run('hello there', 'message', 1, 0);
    row.run('Bash ls', 'tool', 1, 3);
    row.run('the digest', 'digest', 1, -1);
    row.run('left behind', 'message', 9, 0);
    unmigrate13(old);
    old.pragma('user_version = 11');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT rowid, kind, body FROM search_index ORDER BY rowid').all()).toEqual([
      { rowid: 16777216, kind: 'title', body: 'first title' },
      { rowid: 16777217, kind: 'digest', body: 'the digest' },
      { rowid: 16777218, kind: 'message', body: 'hello there' },
      { rowid: 16777221, kind: 'tool', body: 'Bash ls' },
      { rowid: 33554432, kind: 'title', body: 'second title' },
    ]);
    expect(db.prepare(`SELECT body FROM search_index WHERE search_index MATCH 'kind : "digest"'`).all()).toEqual([{ body: 'the digest' }]);
    db.close();
  });
});

describe('migration 11', () => {
  it('seeds who uploads each project from the activity log, skipping labels shared by two tokens', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    const token = old.prepare("INSERT INTO tokens(id, label, scope, hash, created_at) VALUES (?, ?, 'ingest', ?, 'x')");
    token.run(1, 'pc', 'h1');
    token.run(2, 'twin', 'h2');
    token.run(3, 'twin', 'h3');
    const upload = old.prepare("INSERT INTO activity(at, direction, action, project_key, actor) VALUES (?, 'in', 'upload', ?, ?)");
    upload.run('2026-10-01T00:00:00.000Z', 'p', 'pc');
    upload.run('2026-10-02T00:00:00.000Z', 'p', 'pc');
    upload.run('2026-10-02T00:00:00.000Z', 'p', 'twin');
    old.exec('DROP TABLE project_uploaders');
    unmigrate13(old);
    old.pragma('user_version = 10');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT project_key, token_id, last_upload_at FROM project_uploaders').all()).toEqual([
      { project_key: 'p', token_id: 1, last_upload_at: '2026-10-02T00:00:00.000Z' },
    ]);
    db.close();
  });
});

describe('migration 13', () => {
  it('adds what started each run to the activity log, leaving older rows without one', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate13(old);
    old.prepare("INSERT INTO activity(at, direction, action, actor) VALUES ('2026-10-21T00:00:00Z', 'in', 'sync', 'pc')").run();
    old.pragma('user_version = 12');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT actor, trigger FROM activity').all()).toEqual([{ actor: 'pc', trigger: null }]);
    db.close();
  });
});

describe('migration 14', () => {
  it('creates the waitlist table on an older database', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate14(old);
    old.pragma('user_version = 13');
    old.close();
    const db = openDb(path);
    db.prepare("INSERT INTO waitlist(email, created_at) VALUES ('a@b.co', '2026-11-15T00:00:00Z')").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM waitlist').get()).toEqual({ n: 1 });
    db.close();
  });
});

describe('migration 15', () => {
  it("adds a computer's heartbeat and mark, empty for the computers already connected", () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate15(old);
    old.prepare("INSERT INTO tokens(label, scope, hash, created_at) VALUES ('pc', 'ingest', 'h', '2026-12-01T00:00:00Z')").run();
    old.pragma('user_version = 14');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT label, heartbeat_at, mark, marked_at FROM tokens').all()).toEqual([
      { label: 'pc', heartbeat_at: null, mark: null, marked_at: null },
    ]);
    expect(() => db.prepare("UPDATE tokens SET mark = 'gone'").run()).toThrow(/CHECK/);
    db.close();
  });
});

describe('migration 16', () => {
  it('adds a name and the reported client to each Claude app connection, empty for the ones already connected', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate16(old);
    old.prepare("INSERT INTO oauth_grants(client_id, client_name, scopes, created_at) VALUES ('c', 'claude.ai', 'hub.read', '2026-12-01T00:00:00Z')").run();
    old.pragma('user_version = 15');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT client_name, label, client_info FROM oauth_grants').all()).toEqual([
      { client_name: 'claude.ai', label: null, client_info: null },
    ]);
    db.close();
  });
});

describe('migration 17', () => {
  it('adds a place for merged project names, empty at first', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate17(old);
    old.pragma('user_version = 16');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_merges').get()).toEqual({ n: 0 });
    expect(() => db.prepare("INSERT INTO project_merges(project_key, into_key, created_at) VALUES ('a', 'a', 'now')").run()).toThrow(/CHECK/);
    db.close();
  });
});

describe('migration 18', () => {
  it('adds empty tags beside the sessions already stored', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate18(old);
    old.pragma('user_version = 17');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM shown_tags').get()).toEqual({ n: 0 });
    db.close();
  });
});

describe('migration 19', () => {
  it('starts with no project marked as work', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'hub-db-')), 'hub.sqlite');
    const old = openDb(path);
    unmigrate19(old);
    old.pragma('user_version = 18');
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM work_projects').get()).toEqual({ n: 0 });
    db.close();
  });
});
