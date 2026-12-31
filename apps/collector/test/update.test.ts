import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type Io } from '../src/cli.js';
import { LOCK_FILE, RERUN_FILE, takeLock } from '../src/lock.js';
import { tempDir } from './helpers.js';

/** A stand-in for hub.mjs: answers --version, and records what else it was asked to do beside itself. */
const bundleOf = (version: string): string =>
  `import { appendFileSync } from 'node:fs';\n` +
  `const args = process.argv.slice(2);\n` +
  `if (args[0] === '--version') console.log('${version}');\n` +
  `else appendFileSync(process.argv[1] + '.calls', args.join(' ') + '\\n');\n`;

const OLD = bundleOf('1.0-old');
const NEW = bundleOf('2.0-new');

let io: Io;
let out: string[];
let err: string[];
let bundlePath: string;
let server: Server;
let served: { bundle: string; sha: string | null };
let requests: string[];

const serve = (bundle: string, sha: string | null = createHash('sha256').update(bundle).digest('hex')): void => {
  served = { bundle, sha };
};
const log = (): string => readFileSync(join(io.hubDir, 'update.log'), 'utf8');

beforeEach(async () => {
  requests = [];
  serve(NEW);
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url !== '/hub.mjs') return void res.end('{}');
    if (served.sha !== null) res.setHeader('X-Hub-Sha256', served.sha);
    res.end(req.method === 'HEAD' ? undefined : served.bundle);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  out = [];
  err = [];
  bundlePath = join(tempDir(), 'hub.mjs');
  writeFileSync(bundlePath, OLD);
  io = { home: tempDir(), hubDir: tempDir(), out: (l) => out.push(l), err: (l) => err.push(l), ask: async () => '', bundlePath };
  await run(['init', '--url', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '--token', 'tok'], io);
  out = [];
});

afterEach(() => new Promise((r) => server.close(r)));

const installed = (): string => readFileSync(bundlePath, 'utf8');
const leftovers = (): string[] => readdirSync(join(bundlePath, '..')).filter((f) => f !== 'hub.mjs' && f !== 'hub.mjs.calls');

describe('hub ping: automatic updates', () => {
  it('installs the version the hub serves, and logs it', async () => {
    expect(await run(['ping'], io)).toBe(0);
    expect(installed()).toBe(NEW);
    expect(leftovers()).toEqual([]);
    expect(log()).toMatch(/^\S+ ok updated to 2\.0-new\n$/);
  });

  it('downloads nothing when this is already the version the hub serves', async () => {
    serve(OLD);
    expect(await run(['ping'], io)).toBe(0);
    expect(requests).toEqual(['POST /api/heartbeat', 'HEAD /hub.mjs']);
    expect(existsSync(join(io.hubDir, 'update.log'))).toBe(false);
  });

  it.each([
    ['a download that does not match its checksum', () => serve(NEW, 'f'.repeat(64)), /checksum/],
    ['a version that does not start', () => serve('throw new Error("broken");\n'), /does not start/],
  ])('keeps the old version after %s, and still counts as on', async (_name, arrange, reason) => {
    arrange();
    expect(await run(['ping'], io)).toBe(0);
    expect(installed()).toBe(OLD);
    expect(leftovers()).toEqual([]);
    expect(log()).toMatch(/^\S+ error /);
    expect(log()).toMatch(reason);
  });

  it('leaves the update to a later run while a sync is at work', async () => {
    takeLock(join(io.hubDir, LOCK_FILE), new Date());
    expect(await run(['ping'], io)).toBe(0);
    expect(installed()).toBe(OLD);
    expect(leftovers()).toEqual([]);
  });

  it('starts the sync that found the lock taken by the update', async () => {
    const spawned: string[][] = [];
    io.spawn = ((_cmd: string, args: string[]) => {
      spawned.push(args);
      return { unref: () => {} };
    }) as unknown as Io['spawn'];
    writeFileSync(join(io.hubDir, RERUN_FILE), '');
    await run(['ping'], io);
    expect(spawned).toEqual([[bundlePath, 'sync', '--auto-child']]);
  });

  it('does nothing once updates are turned off, until they are turned on again', async () => {
    await run(['update', 'off'], io);
    await run(['ping'], io);
    expect(installed()).toBe(OLD);
    await run(['update', 'on'], io);
    await run(['ping'], io);
    expect(installed()).toBe(NEW);
  });

  it('never replaces a build that the installer did not put there', async () => {
    const built = join(tempDir(), 'bin.js');
    writeFileSync(built, OLD);
    io.bundlePath = built;
    await run(['ping'], io);
    expect(readFileSync(built, 'utf8')).toBe(OLD);
    expect(requests).toEqual(['POST /api/heartbeat']);
  });

  it('refreshes the slash commands and skills only where they are installed', async () => {
    await run(['ping'], io);
    expect(existsSync(`${bundlePath}.calls`)).toBe(false);

    writeFileSync(bundlePath, OLD);
    const commands = join(io.home, '.claude', 'commands');
    const skills = join(io.home, '.gemini', 'config', 'skills');
    mkdirSync(join(skills, 'hub-sync'), { recursive: true });
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, 'hub-sync.md'), 'old');
    await run(['ping'], io);
    expect(readFileSync(`${bundlePath}.calls`, 'utf8')).toBe(`install-commands --dir ${commands} --antigravity-dir ${skills}\n`);
  });
});

describe('hub update', () => {
  it('updates now, even with automatic updates off, then says it is current', async () => {
    await run(['update', 'off'], io);
    out = [];
    expect(await run(['update'], io)).toBe(0);
    expect(installed()).toBe(NEW);
    expect(out).toEqual(['✓ Updated hub to 2.0-new.']);
    out = [];
    expect(await run(['update'], io)).toBe(0);
    expect(out).toEqual(['✓ hub is already the version your hub serves.']);
  });

  it('fails when the update does', async () => {
    serve(NEW, 'f'.repeat(64));
    expect(await run(['update'], io)).toBe(1);
    expect(err.join('\n')).toMatch(/checksum/);
  });

  it('says so when the hub is too old to name its version', async () => {
    serve(NEW, null);
    expect(await run(['update'], io)).toBe(1);
    expect(err.join('\n')).toMatch(/does not say/);
    expect(installed()).toBe(OLD);
  });

  it('refuses a program sent over plain http from another computer', async () => {
    await run(['init', '--url', 'http://hub.example.com', '--token', 'tok'], io);
    io.fetchImpl = async () => {
      throw new Error('must not be asked');
    };
    expect(await run(['update'], io)).toBe(1);
    expect(err.join('\n')).toMatch(/https/);
  });

  it('doctor points at a failed update until one works', async () => {
    io.runClaude = () => ({ found: false, output: '' });
    serve(NEW, 'f'.repeat(64));
    await run(['ping'], io);
    await run(['doctor'], io);
    expect(out.join('\n')).toMatch(/! Updates\s+the last one failed: .*checksum.*hub update/);
    serve(OLD);
    await run(['ping'], io);
    out = [];
    await run(['doctor'], io);
    expect(out.join('\n')).not.toMatch(/the last one failed/);
  });

  it('status shows the setting and the last update', async () => {
    let crontab = '';
    io.platform = 'linux';
    io.runSchedule = () => ({ status: 0, stdout: crontab });
    await run(['update', 'status'], io);
    expect(out).toEqual(['Automatic updates wait for the hourly heartbeat, which is off. Turn it on with: hub auto on', 'No update yet.']);
    crontab = '17 * * * * node hub.mjs ping # context-hub heartbeat\n';
    out = [];
    await run(['update', 'status'], io);
    expect(out).toEqual(['Automatic updates are on, checked every hour with the heartbeat.', 'No update yet.']);
    await run(['ping'], io);
    await run(['update', 'off'], io);
    out = [];
    await run(['update', 'status'], io);
    expect(out[0]).toBe('Automatic updates are off.');
    expect(out[1]).toMatch(/^Last update: \S+ ok updated to 2\.0-new$/);
  });
});
