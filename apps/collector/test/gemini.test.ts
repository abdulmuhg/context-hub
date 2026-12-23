import { copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { run, type Io } from '../src/cli.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { discoverGemini, GEMINI_PROJECT, importGemini, locateGeminiExport, readGemini } from '../src/gemini.js';
import { runSync } from '../src/sync.js';
import { tempDir, writeRaw } from './helpers.js';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'gemini', 'MyActivity.json');

function chatsIn(hubDir: string) {
  const errors: string[] = [];
  const files = discoverGemini(hubDir, errors);
  expect(errors).toEqual([]);
  return Object.fromEntries(
    files.map((f) => [f.id, { project: f.project_key, messages: readGemini(f).messages.map((m) => (m.kind === 'text' ? [m.role, m.text] : null)) }]),
  );
}

describe('importGemini', () => {
  it('rebuilds chats by conversation link, or by timing where there is none', () => {
    const hubDir = tempDir();
    const r = importGemini(FIXTURE, hubDir, GEMINI_PROJECT);
    expect(r).toMatchObject({ chats: 3, created: 3, updated: 0, prompts: 5, noReply: 1, skipped: 1, grouped: 2 });

    expect(chatsIn(hubDir)).toEqual({
      't-20260302T090000Z': {
        project: GEMINI_PROJECT,
        messages: [
          ['user', 'How do I make a sourdough starter?'],
          ['assistant', 'Mix flour & water.\n\n- Day 1: 50 g each\n- Day 2: feed again'],
          ['user', 'How warm should it be?'],
          ['assistant', 'Around 24°C works well.\nCooler is slower.'],
        ],
      },
      't-20260302T150000Z': {
        project: GEMINI_PROJECT,
        messages: [['user', 'Plan a three day trip to Lisbon\n\n(Attached: lisbon-map.png)']],
      },
      'c-a1b2c3d4e5f6': {
        project: GEMINI_PROJECT,
        messages: [
          ['user', 'Write a haiku about rain'],
          ['assistant', 'Soft rain on the roof'],
          ['user', 'Now one about snow'],
          ['assistant', 'White hush on the pines'],
        ],
      },
    });
  });

  it('leaves unchanged chats untouched, updates grown ones and keeps ones a later export dropped', () => {
    const hubDir = tempDir();
    importGemini(FIXTURE, hubDir, GEMINI_PROJECT);
    const linked = join(hubDir, 'imports', 'gemini', 'c-a1b2c3d4e5f6.json');
    const before = statSync(linked).mtimeMs;
    expect(importGemini(FIXTURE, hubDir, GEMINI_PROJECT)).toMatchObject({ created: 0, updated: 0, unchanged: 3 });
    expect(statSync(linked).mtimeMs).toBe(before);

    const later = tempDir();
    const records = JSON.parse(readFileSync(FIXTURE, 'utf8')).slice(4);
    records.push({ title: 'Prompted And one about sun', titleUrl: 'https://gemini.google.com/app/a1b2c3d4e5f6', time: '2026-03-08T07:00:00Z' });
    writeRaw(join(later, 'MyActivity.json'), JSON.stringify(records));
    expect(importGemini(join(later, 'MyActivity.json'), hubDir, GEMINI_PROJECT)).toMatchObject({ chats: 1, updated: 1 });
    expect(Object.keys(chatsIn(hubDir)).sort()).toEqual(['c-a1b2c3d4e5f6', 't-20260302T090000Z', 't-20260302T150000Z']);
    expect(chatsIn(hubDir)['c-a1b2c3d4e5f6']!.messages.at(-1)).toEqual(['user', 'And one about sun']);
  });

  it('reads a reply tag by tag, so a broken-up tag leaves no markup behind', () => {
    const dir = tempDir();
    const html = '<p>Use <code>a &lt; b</code></p><scr<script>alert(1)</script>ipt>x<style>p{}</style>done, 2 < 3';
    writeRaw(join(dir, 'MyActivity.json'), JSON.stringify([{ title: 'Prompted Compare', time: '2026-03-02T09:00:00Z', safeHtmlItem: [{ html }] }]));
    const hubDir = tempDir();
    importGemini(join(dir, 'MyActivity.json'), hubDir, GEMINI_PROJECT);
    expect(Object.values(chatsIn(hubDir))[0]!.messages[1]).toEqual(['assistant', 'Use a < b\nalert(1)ipt>xdone, 2 < 3']);
  });

  it('refuses a file that is not a list of activity records', () => {
    const dir = tempDir();
    writeRaw(join(dir, 'MyActivity.json'), '{"conversations":[]}');
    expect(() => importGemini(join(dir, 'MyActivity.json'), tempDir(), GEMINI_PROJECT)).toThrow(/should hold a list of records/);
  });
});

describe('locateGeminiExport', () => {
  it('finds the Gemini Apps file in an unzipped Takeout folder', () => {
    const dir = tempDir();
    writeRaw(join(dir, 'Takeout', 'My Activity', 'Gemini Apps', 'MyActivity.json'), '[]');
    writeRaw(join(dir, 'Takeout', 'My Activity', 'Search', 'MyActivity.json'), '[]');
    expect(locateGeminiExport(dir)).toBe(join(dir, 'Takeout', 'My Activity', 'Gemini Apps', 'MyActivity.json'));
  });

  it('explains what to do with the HTML export or a packed archive', () => {
    const dir = tempDir();
    writeRaw(join(dir, 'MyActivity.html'), '<html></html>');
    writeRaw(join(dir, 'takeout.zip'), 'PK');
    expect(() => locateGeminiExport(join(dir, 'MyActivity.html'))).toThrow(/format set to JSON/);
    expect(() => locateGeminiExport(join(dir, 'takeout.zip'))).toThrow(/Unzip it first/);
    expect(() => locateGeminiExport(tempDir())).toThrow(/No MyActivity.json/);
  });
});

describe('hub import gemini', () => {
  let io: Io;
  let out: string[];

  beforeEach(() => {
    out = [];
    io = { home: tempDir(), hubDir: tempDir(), out: (l) => out.push(l), err: (l) => out.push(l), ask: async () => '', exists: () => true };
  });

  it('tracks the Gemini project, and the next sync picks the chats up', async () => {
    expect(await run(['import', 'gemini', FIXTURE], io)).toBe(0);
    expect(loadConfig(io.hubDir).tracked).toEqual([GEMINI_PROJECT]);
    expect(out).toContain('Run `hub sync` to upload them to local:gemini.');

    const report = await runSync({ home: io.home, hubDir: io.hubDir, dryRun: true });
    expect(report.errors).toEqual([]);
    expect(report.wouldUpload.map((r) => [r.project, r.session]).sort()).toEqual([
      [GEMINI_PROJECT, 'gemini:c-a1b2c3d4e5f6'],
      [GEMINI_PROJECT, 'gemini:t-20260302T090000Z'],
      [GEMINI_PROJECT, 'gemini:t-20260302T150000Z'],
    ]);
  });

  it('files the chats under a named project only when it is already tracked', async () => {
    expect(await run(['import', 'gemini', FIXTURE, '--project', 'alpha'], io)).not.toBe(0);
    expect(out.join('\n')).toMatch(/No tracked project matches "alpha"/);

    const cfg = loadConfig(io.hubDir);
    cfg.tracked.push('github.com/me/alpha');
    saveConfig(io.hubDir, cfg);
    const copy = join(tempDir(), 'MyActivity.json');
    copyFileSync(FIXTURE, copy);
    expect(await run(['import', 'gemini', copy, '--project', 'alpha'], io)).toBe(0);
    expect(loadConfig(io.hubDir).tracked).toEqual(['github.com/me/alpha']);
    expect(new Set(Object.values(chatsIn(io.hubDir)).map((c) => c.project))).toEqual(new Set(['github.com/me/alpha']));
  });

  it('reports an unreadable chat file instead of failing the sync', async () => {
    await run(['import', 'gemini', FIXTURE], io);
    writeFileSync(join(io.hubDir, 'imports', 'gemini', 'broken.json'), '{');
    const report = await runSync({ home: io.home, hubDir: io.hubDir, dryRun: true });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(/^gemini:broken: /);
    expect(report.wouldUpload).toHaveLength(3);
  });
});
