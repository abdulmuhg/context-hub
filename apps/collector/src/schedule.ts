import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Fail } from './errors.js';

/**
 * How often the computer tells the hub it is on (`hub ping`). The hub calls a computer that has sent one
 * switched off after three hours without another, so this must stay well under that.
 */
export const HEARTBEAT_MINUTES = 60;

const TASK_NAME = 'context-hub heartbeat';
const AGENT_LABEL = 'dev.context-hub.heartbeat';
const CRON_MARK = '# context-hub heartbeat';

/** Runs a program and waits. `error` is set when it could not be started at all (for example, not installed). */
export type ScheduleRunner = (cmd: string, args: string[], input?: string) => { status: number | null; stdout: string; error?: Error };

export interface ScheduleEnv {
  platform: NodeJS.Platform;
  home: string;
  hubDir: string;
  run?: ScheduleRunner;
}

const defaultRun: ScheduleRunner = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, timeout: 20_000, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? '', ...(r.error ? { error: r.error } : {}) };
};

const runner = (env: ScheduleEnv): ScheduleRunner => env.run ?? defaultRun;

function mustRun(env: ScheduleEnv, cmd: string, args: string[], input?: string): string {
  const r = runner(env)(cmd, args, input);
  if (r.error) throw new Fail(`Couldn't run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Fail(`${cmd} ${args[0] ?? ''} failed (exit ${r.status ?? 'none'})`);
  return r.stdout;
}

// Windows: Task Scheduler starts wscript with a script that runs node hidden, so no console window flashes each hour.
const vbsPath = (env: ScheduleEnv): string => join(env.hubDir, 'heartbeat.vbs');
const vbsQuote = (s: string): string => `""${s.replace(/"/g, '""')}""`;

// macOS: a LaunchAgent in the user's own folder.
const plistPath = (env: ScheduleEnv): string => join(env.home, 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`);
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Elsewhere: a line in the user's crontab, found again by its comment.
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function crontabLines(env: ScheduleEnv): string[] {
  const r = runner(env)('crontab', ['-l']);
  if (r.error) throw new Fail(`Couldn't run crontab: ${r.error.message}`);
  // crontab -l exits non-zero when the user has no crontab yet.
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter((l) => l !== '') : [];
}

const writeCrontab = (env: ScheduleEnv, lines: string[]): void => {
  mustRun(env, 'crontab', ['-'], lines.length === 0 ? '' : `${lines.join('\n')}\n`);
};

/**
 * Has this computer run `hub ping` every HEARTBEAT_MINUTES with the given node and hub script, replacing any
 * heartbeat set up before. Throws a Fail that says what went wrong.
 */
export function heartbeatOn(env: ScheduleEnv, nodePath: string, bundlePath: string): void {
  if (env.platform === 'win32') {
    mkdirSync(env.hubDir, { recursive: true });
    writeFileSync(vbsPath(env), `CreateObject("WScript.Shell").Run "${vbsQuote(nodePath)} ${vbsQuote(bundlePath)} ping", 0, False\r\n`);
    mustRun(env, 'schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(HEARTBEAT_MINUTES), '/TN', TASK_NAME, '/TR', `wscript.exe //B "${vbsPath(env)}"`]);
    return;
  }
  if (env.platform === 'darwin') {
    const path = plistPath(env);
    const args = [nodePath, bundlePath, 'ping'].map((a) => `<string>${xml(a)}</string>`).join('');
    mkdirSync(join(env.home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      path,
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
        `<plist version="1.0"><dict><key>Label</key><string>${AGENT_LABEL}</string>` +
        `<key>ProgramArguments</key><array>${args}</array>` +
        `<key>StartInterval</key><integer>${HEARTBEAT_MINUTES * 60}</integer><key>RunAtLoad</key><true/>` +
        `<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string></dict></plist>\n`,
    );
    // An agent loaded before keeps its old arguments until it is unloaded; unloading one that is not loaded fails harmlessly.
    runner(env)('launchctl', ['unload', path]);
    mustRun(env, 'launchctl', ['load', '-w', path]);
    return;
  }
  const minute = 17;
  const line = `${minute} * * * * ${shQuote(nodePath)} ${shQuote(bundlePath)} ping >/dev/null 2>&1 ${CRON_MARK}`;
  writeCrontab(env, [...crontabLines(env).filter((l) => !l.includes(CRON_MARK)), line]);
}

/** Stops the heartbeat. True when there was one to stop. */
export function heartbeatOff(env: ScheduleEnv): boolean {
  if (env.platform === 'win32') {
    const r = runner(env)('schtasks', ['/Delete', '/F', '/TN', TASK_NAME]);
    rmSync(vbsPath(env), { force: true });
    return !r.error && r.status === 0;
  }
  if (env.platform === 'darwin') {
    const path = plistPath(env);
    if (!existsSync(path)) return false;
    runner(env)('launchctl', ['unload', '-w', path]);
    rmSync(path, { force: true });
    return true;
  }
  const lines = crontabLines(env);
  const kept = lines.filter((l) => !l.includes(CRON_MARK));
  if (kept.length === lines.length) return false;
  writeCrontab(env, kept);
  return true;
}

/** Whether this computer has a heartbeat set up. False when that cannot be checked. */
export function heartbeatScheduled(env: ScheduleEnv): boolean {
  if (env.platform === 'win32') {
    const r = runner(env)('schtasks', ['/Query', '/TN', TASK_NAME]);
    return !r.error && r.status === 0;
  }
  if (env.platform === 'darwin') return existsSync(plistPath(env));
  try {
    return crontabLines(env).some((l) => l.includes(CRON_MARK));
  } catch {
    return false;
  }
}
