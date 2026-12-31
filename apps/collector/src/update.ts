import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ANTIGRAVITY_SKILLS, SLASH_COMMANDS } from './commands.js';
import { Fail, HttpStatusError, plainReason, UnreachableError } from './errors.js';
import { LOCK_FILE, releaseLock, takeLock } from './lock.js';

/** The file name the installers give the hub command. Any other file is a build of someone's own, never replaced. */
const INSTALLED_NAME = 'hub.mjs';

export interface UpdateEnv {
  home: string;
  hubDir: string;
  serverUrl: string;
  bundlePath: string;
  nodePath: string;
  fetchImpl?: typeof fetch;
  now: () => Date;
}

export type UpdateResult =
  | { status: 'current' }
  /** `warning`: the new version is in place, but something after that went wrong. */
  | { status: 'updated'; version: string; warning?: string }
  /** Nothing was wrong with the update itself; it cannot happen here, or not now. */
  | { status: 'skipped'; reason: string };

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The update is a program this computer will run, so it must come from the hub itself, unread and unchanged on the way. */
function trusted(serverUrl: string): boolean {
  const { protocol, hostname } = new URL(serverUrl);
  return protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

async function ask(env: UpdateEnv, method: 'GET' | 'HEAD', timeoutMs: number): Promise<Response> {
  const base = env.serverUrl.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await (env.fetchImpl ?? fetch)(`${base}/hub.mjs`, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new UnreachableError(base, plainReason(e));
  }
  if (!res.ok) throw new HttpStatusError(method, '/hub.mjs', res.status);
  return res;
}

const runNode = (env: UpdateEnv, args: string[]) => spawnSync(env.nodePath, args, { encoding: 'utf8', timeout: 20_000, windowsHide: true });

/** Has the new version write its slash commands and skills over the ones installed here. Returns what went wrong, if anything did. */
function refreshCommands(env: UpdateEnv): string | undefined {
  const commands = join(env.home, '.claude', 'commands');
  if (!Object.keys(SLASH_COMMANDS).some((name) => existsSync(join(commands, name)))) return undefined;
  const skills = join(env.home, '.gemini', 'config', 'skills');
  const hasSkills = Object.keys(ANTIGRAVITY_SKILLS).some((name) => existsSync(join(skills, name)));
  const r = runNode(env, [env.bundlePath, 'install-commands', '--dir', commands, ...(hasSkills ? ['--antigravity-dir', skills] : [])]);
  return r.status === 0 ? undefined : "its slash commands couldn't be refreshed. Run: hub install-commands";
}

/**
 * Replaces the installed hub command with the one the hub serves, when they differ. The new file is checked
 * and started once beside the old one before it takes its place, so a failure at any step leaves the old one working.
 */
export async function updateHub(env: UpdateEnv): Promise<UpdateResult> {
  if (basename(env.bundlePath) !== INSTALLED_NAME) {
    return { status: 'skipped', reason: `${env.bundlePath} was not put there by the installer, so it is not updated.` };
  }
  if (!trusted(env.serverUrl)) return { status: 'skipped', reason: `Updates need an https address, and this hub's is ${env.serverUrl}.` };

  const wanted = (await ask(env, 'HEAD', 10_000)).headers.get('x-hub-sha256');
  if (!wanted) return { status: 'skipped', reason: 'This hub does not say which version it serves. Update the hub first.' };
  if (wanted === sha256(readFileSync(env.bundlePath))) return { status: 'current' };

  const data = new Uint8Array(await (await ask(env, 'GET', 60_000)).arrayBuffer());
  if (sha256(data) !== wanted) throw new Fail('The downloaded update does not match its checksum. The old version stays.');

  // Node runs a file as a module only when its name ends in .mjs.
  const next = join(dirname(env.bundlePath), `hub-update-${process.pid}.mjs`);
  let version: string;
  try {
    writeFileSync(next, data);
    const started = runNode(env, [next, '--version']);
    version = started.stdout?.trim() ?? '';
    if (started.status !== 0 || version === '') throw new Fail('The downloaded update does not start on this computer. The old version stays.');

    const held = takeLock(join(env.hubDir, LOCK_FILE), env.now());
    if (!held) return { status: 'skipped', reason: 'A sync is running on this computer. Try again once it finishes.' };
    try {
      renameSync(next, env.bundlePath);
    } finally {
      releaseLock(held);
    }
  } finally {
    rmSync(next, { force: true });
  }
  const warning = refreshCommands(env);
  return { status: 'updated', version, ...(warning ? { warning } : {}) };
}
