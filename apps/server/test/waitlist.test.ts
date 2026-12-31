import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { addToWaitlist, countWaitlist, listWaitlist, normalizeEmail, removeFromWaitlist, WAITLIST_DAILY_MAX, WAITLIST_MAX } from '../src/waitlist.js';

const NOW = '2026-11-15T00:00:00.000Z';
let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
});

describe('waitlist', () => {
  it('normalises: trims, lowercases, and refuses what is not an address', () => {
    expect(normalizeEmail('  Ada@Example.COM ')).toBe('ada@example.com');
    for (const bad of [null, '', 'ada', 'ada@', '@example.com', 'ada@example', 'a b@example.com', 'a@b@c.com', `${'a'.repeat(250)}@x.co`]) {
      expect(normalizeEmail(bad)).toBeNull();
    }
  });

  it('stores an address once', () => {
    expect(addToWaitlist(db, 'ada@example.com', NOW)).toBe('added');
    expect(addToWaitlist(db, 'ada@example.com', NOW)).toBe('exists');
    expect(countWaitlist(db)).toBe(1);
    expect(listWaitlist(db)).toEqual([{ email: 'ada@example.com', created_at: NOW }]);
  });

  it('stops at the limit', () => {
    const insert = db.prepare('INSERT INTO waitlist(email, created_at) VALUES (?, ?)');
    db.transaction(() => {
      for (let i = 0; i < WAITLIST_MAX; i++) insert.run(`u${i}@example.com`, NOW);
    })();
    expect(addToWaitlist(db, 'late@example.com', NOW)).toBe('full');
    expect(addToWaitlist(db, 'u1@example.com', NOW)).toBe('exists');
  });

  it('takes at most the daily number of new addresses in one UTC day, then more the next day', () => {
    const insert = db.prepare('INSERT INTO waitlist(email, created_at) VALUES (?, ?)');
    db.transaction(() => {
      for (let i = 0; i < WAITLIST_DAILY_MAX; i++) insert.run(`d${i}@example.com`, '2026-11-15T08:00:00.000Z');
    })();
    expect(addToWaitlist(db, 'late@example.com', '2026-11-15T23:59:00.000Z')).toBe('full');
    expect(addToWaitlist(db, 'd1@example.com', '2026-11-15T23:59:00.000Z')).toBe('exists');
    expect(addToWaitlist(db, 'late@example.com', '2026-11-16T00:01:00.000Z')).toBe('added');
  });

  it('removes one address', () => {
    addToWaitlist(db, 'ada@example.com', NOW);
    expect(removeFromWaitlist(db, 'ada@example.com')).toBe(true);
    expect(removeFromWaitlist(db, 'ada@example.com')).toBe(false);
  });
});
