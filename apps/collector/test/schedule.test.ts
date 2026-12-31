import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { docsTimerOff, docsTimerOn, docsTimerScheduled, heartbeatOff, heartbeatOn, heartbeatScheduled, type ScheduleEnv, type ScheduleRunner } from '../src/schedule.js';
import { tempDir } from './helpers.js';

interface Call {
  cmd: string;
  args: string[];
  input?: string;
}

function fakeOs(platform: NodeJS.Platform, answer: (c: Call) => { status: number | null; stdout?: string; error?: Error } = () => ({ status: 0 })) {
  const calls: Call[] = [];
  const run: ScheduleRunner = (cmd, args, input) => {
    const call = { cmd, args, ...(input === undefined ? {} : { input }) };
    calls.push(call);
    const a = answer(call);
    return { status: a.status, stdout: a.stdout ?? '', ...(a.error ? { error: a.error } : {}) };
  };
  const env: ScheduleEnv = { platform, home: tempDir(), hubDir: tempDir(), run };
  return { env, calls };
}

/** A crontab kept in memory, as `crontab -l` and `crontab -` see it. */
function fakeCrontab(start: string | null) {
  let tab = start;
  return fakeOs('linux', ({ cmd, args, input }) => {
    if (cmd !== 'crontab') return { status: 1 };
    if (args[0] === '-l') return tab === null ? { status: 1 } : { status: 0, stdout: tab };
    tab = input ?? '';
    return { status: 0 };
  });
}

describe('the hourly heartbeat on Linux', () => {
  it('adds one line to the crontab and keeps the lines already there', () => {
    const os = fakeCrontab('0 3 * * * /usr/bin/backup\n');
    heartbeatOn(os.env, '/usr/bin/node', '/home/me/.local/share/hub.mjs');
    const written = os.calls.at(-1)!;
    expect(written.args).toEqual(['-']);
    expect(written.input).toBe(
      "0 3 * * * /usr/bin/backup\n17 * * * * '/usr/bin/node' '/home/me/.local/share/hub.mjs' ping >/dev/null 2>&1 # context-hub heartbeat\n",
    );
    expect(heartbeatScheduled(os.env)).toBe(true);
  });

  it('replaces its own line rather than adding a second one', () => {
    const os = fakeCrontab(null);
    heartbeatOn(os.env, '/old/node', '/old/hub.mjs');
    heartbeatOn(os.env, '/new/node', "/it's/hub.mjs");
    expect(os.calls.at(-1)!.input).toBe("17 * * * * '/new/node' '/it'\\''s/hub.mjs' ping >/dev/null 2>&1 # context-hub heartbeat\n");
  });

  it('off removes only its own line, and says whether there was one', () => {
    const os = fakeCrontab('0 3 * * * /usr/bin/backup\n');
    expect(heartbeatOff(os.env)).toBe(false);
    heartbeatOn(os.env, '/usr/bin/node', '/hub.mjs');
    expect(heartbeatOff(os.env)).toBe(true);
    expect(os.calls.at(-1)!.input).toBe('0 3 * * * /usr/bin/backup\n');
    expect(heartbeatScheduled(os.env)).toBe(false);
  });

  it('says what went wrong when crontab is not installed', () => {
    const os = fakeOs('linux', () => ({ status: null, error: new Error('spawnSync crontab ENOENT') }));
    expect(() => heartbeatOn(os.env, '/usr/bin/node', '/hub.mjs')).toThrow("Couldn't run crontab: spawnSync crontab ENOENT");
    expect(heartbeatScheduled(os.env)).toBe(false);
  });
});

describe('the hourly heartbeat on Windows', () => {
  it('writes a script that runs hub ping hidden and schedules it every 60 minutes', () => {
    const os = fakeOs('win32');
    heartbeatOn(os.env, 'C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\me\\hub.mjs');
    const script = join(os.env.hubDir, 'heartbeat.vbs');
    expect(readFileSync(script, 'utf8')).toBe(
      'CreateObject("WScript.Shell").Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\Users\\me\\hub.mjs"" ping", 0, False\r\n',
    );
    expect(os.calls).toEqual([
      {
        cmd: 'schtasks',
        args: ['/Create', '/F', '/SC', 'MINUTE', '/MO', '60', '/TN', 'context-hub heartbeat', '/TR', `wscript.exe //B "${script}"`],
      },
    ]);
  });

  it('off deletes the task and the script', () => {
    const os = fakeOs('win32');
    heartbeatOn(os.env, 'node.exe', 'hub.mjs');
    expect(heartbeatOff(os.env)).toBe(true);
    expect(os.calls.at(-1)).toEqual({ cmd: 'schtasks', args: ['/Delete', '/F', '/TN', 'context-hub heartbeat'] });
    expect(existsSync(join(os.env.hubDir, 'heartbeat.vbs'))).toBe(false);
  });

  it('status asks Task Scheduler', () => {
    expect(heartbeatScheduled(fakeOs('win32').env)).toBe(true);
    expect(heartbeatScheduled(fakeOs('win32', () => ({ status: 1 })).env)).toBe(false);
  });

  it('fails with the exit code when schtasks refuses', () => {
    const os = fakeOs('win32', () => ({ status: 5 }));
    expect(() => heartbeatOn(os.env, 'node.exe', 'hub.mjs')).toThrow('schtasks /Create failed (exit 5)');
  });
});

describe('the hourly heartbeat on macOS', () => {
  it('writes a LaunchAgent that runs hub ping every hour and loads it', () => {
    const os = fakeOs('darwin');
    heartbeatOn(os.env, '/usr/local/bin/node', '/Users/me/R&D/hub.mjs');
    const plist = join(os.env.home, 'Library', 'LaunchAgents', 'dev.context-hub.heartbeat.plist');
    const text = readFileSync(plist, 'utf8');
    expect(text).toContain('<array><string>/usr/local/bin/node</string><string>/Users/me/R&amp;D/hub.mjs</string><string>ping</string></array>');
    expect(text).toContain('<key>StartInterval</key><integer>3600</integer>');
    expect(os.calls).toEqual([
      { cmd: 'launchctl', args: ['unload', plist] },
      { cmd: 'launchctl', args: ['load', '-w', plist] },
    ]);
    expect(heartbeatScheduled(os.env)).toBe(true);
  });

  it('off unloads and removes the agent', () => {
    const os = fakeOs('darwin');
    expect(heartbeatOff(os.env)).toBe(false);
    heartbeatOn(os.env, 'node', 'hub.mjs');
    expect(heartbeatOff(os.env)).toBe(true);
    expect(heartbeatScheduled(os.env)).toBe(false);
  });
});

describe('the notes timer beside the heartbeat', () => {
  it('on Windows is a task and a script of its own', () => {
    const os = fakeOs('win32');
    heartbeatOn(os.env, 'node.exe', 'hub.mjs');
    docsTimerOn(os.env, 'node.exe', 'hub.mjs');
    const script = join(os.env.hubDir, 'docs.vbs');
    expect(readFileSync(script, 'utf8')).toBe('CreateObject("WScript.Shell").Run """node.exe"" ""hub.mjs"" docs auto run", 0, False\r\n');
    expect(os.calls.at(-1)!.args).toEqual(['/Create', '/F', '/SC', 'MINUTE', '/MO', '15', '/TN', 'context-hub docs', '/TR', `wscript.exe //B "${script}"`]);
    docsTimerOff(os.env);
    expect(os.calls.at(-1)!.args).toEqual(['/Delete', '/F', '/TN', 'context-hub docs']);
    expect(existsSync(script)).toBe(false);
    expect(existsSync(join(os.env.hubDir, 'heartbeat.vbs'))).toBe(true);
  });

  it('on macOS is an agent of its own', () => {
    const os = fakeOs('darwin');
    heartbeatOn(os.env, 'node', 'hub.mjs');
    docsTimerOn(os.env, 'node', 'hub.mjs');
    const text = readFileSync(join(os.env.home, 'Library', 'LaunchAgents', 'dev.context-hub.docs.plist'), 'utf8');
    expect(text).toContain('<string>hub.mjs</string><string>docs</string><string>auto</string><string>run</string></array>');
    expect(text).toContain('<key>StartInterval</key><integer>900</integer>');
    expect(docsTimerOff(os.env)).toBe(true);
    expect(docsTimerScheduled(os.env)).toBe(false);
    expect(heartbeatScheduled(os.env)).toBe(true);
  });
});
