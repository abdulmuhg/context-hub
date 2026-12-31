import { vi } from 'vitest';

// No test may start the real Claude Code, which would use the plan of whoever runs the tests.
// A test that wants a writer passes a fake `llm` (or a fake runner) of its own.
vi.mock('../src/claude-llm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/claude-llm.js')>()),
  findClaude: () => null,
}));

// Likewise no test may run the real git or gh to gather facts. A test passes a fake runner.
vi.mock('../src/git-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/git-facts.js')>()),
  realRunner: () => null,
}));

// Nor may a test add a scheduled task, LaunchAgent or crontab line to the machine running it. A test that checks
// what a timer asks of the OS passes its own runner; every other run gets one that does nothing and succeeds.
vi.mock('../src/schedule.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/schedule.js')>();
  const quiet: import('../src/schedule.js').ScheduleRunner = () => ({ status: 0, stdout: '' });
  const safe = (env: import('../src/schedule.js').ScheduleEnv) => (env.run ? env : { ...env, run: quiet });
  return {
    ...real,
    docsTimerOn: (env: import('../src/schedule.js').ScheduleEnv, node: string, bundle: string) => real.docsTimerOn(safe(env), node, bundle),
    docsTimerOff: (env: import('../src/schedule.js').ScheduleEnv) => real.docsTimerOff(safe(env)),
    docsTimerScheduled: (env: import('../src/schedule.js').ScheduleEnv) => real.docsTimerScheduled(safe(env)),
    heartbeatOn: (env: import('../src/schedule.js').ScheduleEnv, node: string, bundle: string) => real.heartbeatOn(safe(env), node, bundle),
    heartbeatOff: (env: import('../src/schedule.js').ScheduleEnv) => real.heartbeatOff(safe(env)),
    heartbeatScheduled: (env: import('../src/schedule.js').ScheduleEnv) => real.heartbeatScheduled(safe(env)),
  };
});
