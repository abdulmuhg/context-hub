import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION } from './db.js';

export interface BackupCheck {
  ok: boolean;
  /** Why the copy cannot be restored, when ok is false. */
  problem: string | null;
  schemaVersion: number | null;
  projects: number | null;
  sessions: number | null;
}

const FAILED = { projects: null, sessions: null };

/**
 * Opens a backup the way a restore would and checks it is usable: SQLite's own integrity check,
 * a schema this hub can run (older is fine, it migrates on start) and readable core tables.
 * The file is opened from a throwaway copy, because a backup in WAL mode needs a writable folder
 * even to read, and the backup itself must never be changed by checking it.
 */
export function checkBackup(path: string): BackupCheck {
  const dir = mkdtempSync(join(tmpdir(), 'hub-check-'));
  const copy = join(dir, 'check.sqlite');
  let db: Database.Database | null = null;
  try {
    try {
      copyFileSync(path, copy);
      db = new Database(copy, { fileMustExist: true });
      const integrity = db.pragma('integrity_check', { simple: true }) as string;
      if (integrity !== 'ok') return { ok: false, problem: `integrity check failed: ${integrity}`, schemaVersion: null, ...FAILED };
    } catch (e) {
      return { ok: false, problem: `not a readable SQLite database: ${e instanceof Error ? e.message : String(e)}`, schemaVersion: null, ...FAILED };
    }
    const schemaVersion = db.pragma('user_version', { simple: true }) as number;
    if (schemaVersion === 0) return { ok: false, problem: 'not a context-hub database (no schema)', schemaVersion, ...FAILED };
    if (schemaVersion > SCHEMA_VERSION) {
      return { ok: false, problem: `made by a newer hub (schema ${schemaVersion}, this one runs ${SCHEMA_VERSION})`, schemaVersion, ...FAILED };
    }
    try {
      const count = (table: string) => (db!.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      return { ok: true, problem: null, schemaVersion, projects: count('projects'), sessions: count('sessions') };
    } catch (e) {
      return { ok: false, problem: `core tables unreadable: ${e instanceof Error ? e.message : String(e)}`, schemaVersion, ...FAILED };
    }
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
