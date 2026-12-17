import type { Db } from './db.js';
import { consumeConnectCode } from './oauth/store.js';
import { createToken, retireIngestToken } from './tokens.js';

const MAX_NAME = 40;

/** A computer name from the wire: letters, digits, space, `.`, `_` and `-` only, at most 40 characters, never empty. */
export function cleanDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return 'computer';
  const name = raw.replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, MAX_NAME).trim();
  return name === '' ? 'computer' : name;
}

/** Swaps a device code for a new upload token labelled with the computer's name. When `retire` is the computer's current upload token, it is revoked once the new one exists. Null for a wrong, used or expired code. */
export function exchangeDeviceCode(
  db: Db,
  input: { code: string; name: string; retire?: string },
  now: string,
): { token: string; label: string } | null {
  return db.transaction(() => {
    if (!consumeConnectCode(db, input.code, now, 'device')) return null;
    const label = cleanDeviceName(input.name);
    const made = { token: createToken(db, label, 'ingest', now).token, label };
    if (input.retire) retireIngestToken(db, input.retire, now);
    return made;
  })();
}

/** Notes that a computer said "I'm here" now: it is switched on, whether or not it has anything to upload. */
export function recordHeartbeat(db: Db, tokenId: number, now: string): void {
  db.prepare('UPDATE tokens SET heartbeat_at = ? WHERE id = ?').run(now, tokenId);
}

/** What the owner can say about a computer they know is off: away for a while, or retired for good. */
export type ComputerMark = 'away' | 'retired';

/**
 * Sets or clears (null) the owner's mark on a connected computer. The mark holds until the
 * computer's next sync run. False when the id names no live upload token.
 */
export function markComputer(db: Db, tokenId: number, mark: ComputerMark | null, now: string): boolean {
  const info = db
    .prepare("UPDATE tokens SET mark = ?, marked_at = ? WHERE id = ? AND scope = 'ingest' AND revoked_at IS NULL")
    .run(mark, mark === null ? null : now, tokenId);
  return info.changes === 1;
}
