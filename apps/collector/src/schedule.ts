import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Fail } from './errors.js';

/**
 * How often the computer tells the hub it is on (`hub ping`). The hub calls a computer that has sent one
 * switched off after three hours without another, so this must stay well under that.
 */
export const HEARTBEAT_MINUTES = 60;

/** How often `hub docs auto on` uploads the folders of notes. */
export const DOCS_MINUTES = 15;

/** A hub command the OS runs on a timer. */
interface Job {
  /** Names the scheduled task, the LaunchAgent, the script and the crontab comment, so it never changes. */
  name: string;
  args: string[];
  minutes: number;
  /** The same interval as crontab writes it. */
  cron: string;
}

const HEARTBEAT: Job = { name: 'heartbeat', args: ['ping'], minutes: HEARTBEAT_MINUTES, cron: '17 * * * *' };
const DOCS_TIMER: Job = { name: 'docs', args: ['docs', 'auto', 'run'], minutes: DOCS_MINUTES, cron: `*/${DOCS_MINUTES} * * * *` };

const taskName = (job: Job): string => `context-hub ${job.name}`;
const cronMark = (job: Job): string => `# context-hub ${job.name}`;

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

// Windows: Task Scheduler starts wscript with a script that runs node hidden, so no console window flashes each time.
const vbsPath = (env: ScheduleEnv, job: Job): string => join(env.hubDir, `${job.name}.vbs`);
const vbsQuote = (s: string): string => `""${s.replace(/"/g, '""')}""`;

// macOS: a LaunchAgent in the user's own folder.
const agentLabel = (job: Job): string => `dev.context-hub.${job.name}`;
const plistPath = (env: ScheduleEnv, job: Job): string => join(env.home, 'Library', 'LaunchAgents', `${agentLabel(job)}.plist`);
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

/** Has this computer run the job with the given node and hub script, replacing the same job set up before. */
function turnOn(job: Job, env: ScheduleEnv, nodePath: string, bundlePath: string): void {
  if (env.platform === 'win32') {
    mkdirSync(env.hubDir, { recursive: true });
    const script = vbsPath(env, job);
    writeFileSync(script, `CreateObject("WScript.Shell").Run "${vbsQuote(nodePath)} ${vbsQuote(bundlePath)} ${job.args.join(' ')}", 0, False\r\n`);
    mustRun(env, 'schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(job.minutes), '/TN', taskName(job), '/TR', `wscript.exe //B "${script}"`]);
    return;
  }
  if (env.platform === 'darwin') {
    const path = plistPath(env, job);
    const args = [nodePath, bundlePath, ...job.args].map((a) => `<string>${xml(a)}</string>`).join('');
    mkdirSync(join(env.home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      path,
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
        `<plist version="1.0"><dict><key>Label</key><string>${agentLabel(job)}</string>` +
        `<key>ProgramArguments</key><array>${args}</array>` +
        `<key>StartInterval</key><integer>${job.minutes * 60}</integer><key>RunAtLoad</key><true/>` +
        `<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string></dict></plist>\n`,
    );
    // An agent loaded before keeps its old arguments until it is unloaded; unloading one that is not loaded fails harmlessly.
    runner(env)('launchctl', ['unload', path]);
    mustRun(env, 'launchctl', ['load', '-w', path]);
    return;
  }
  const line = `${job.cron} ${shQuote(nodePath)} ${shQuote(bundlePath)} ${job.args.join(' ')} >/dev/null 2>&1 ${cronMark(job)}`;
  writeCrontab(env, [...crontabLines(env).filter((l) => !l.includes(cronMark(job))), line]);
}

/** True when there was one to stop. */
function turnOff(job: Job, env: ScheduleEnv): boolean {
  if (env.platform === 'win32') {
    const r = runner(env)('schtasks', ['/Delete', '/F', '/TN', taskName(job)]);
    rmSync(vbsPath(env, job), { force: true });
    return !r.error && r.status === 0;
  }
  if (env.platform === 'darwin') {
    const path = plistPath(env, job);
    if (!existsSync(path)) return false;
    runner(env)('launchctl', ['unload', '-w', path]);
    rmSync(path, { force: true });
    return true;
  }
  const lines = crontabLines(env);
  const kept = lines.filter((l) => !l.includes(cronMark(job)));
  if (kept.length === lines.length) return false;
  writeCrontab(env, kept);
  return true;
}

/** False when that cannot be checked. */
function isOn(job: Job, env: ScheduleEnv): boolean {
  if (env.platform === 'win32') {
    const r = runner(env)('schtasks', ['/Query', '/TN', taskName(job)]);
    return !r.error && r.status === 0;
  }
  if (env.platform === 'darwin') return existsSync(plistPath(env, job));
  try {
    return crontabLines(env).some((l) => l.includes(cronMark(job)));
  } catch {
    return false;
  }
}

/**
 * Has this computer run `hub ping` every HEARTBEAT_MINUTES, replacing any heartbeat set up before.
 * Throws a Fail that says what went wrong.
 */
export const heartbeatOn = (env: ScheduleEnv, nodePath: string, bundlePath: string): void => turnOn(HEARTBEAT, env, nodePath, bundlePath);
/** Stops the heartbeat. True when there was one to stop. */
export const heartbeatOff = (env: ScheduleEnv): boolean => turnOff(HEARTBEAT, env);
/** Whether this computer has a heartbeat set up. False when that cannot be checked. */
export const heartbeatScheduled = (env: ScheduleEnv): boolean => isOn(HEARTBEAT, env);

/** The same three for the timer that uploads the folders of notes every DOCS_MINUTES. */
export const docsTimerOn = (env: ScheduleEnv, nodePath: string, bundlePath: string): void => turnOn(DOCS_TIMER, env, nodePath, bundlePath);
export const docsTimerOff = (env: ScheduleEnv): boolean => turnOff(DOCS_TIMER, env);
export const docsTimerScheduled = (env: ScheduleEnv): boolean => isOn(DOCS_TIMER, env);
