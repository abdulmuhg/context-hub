import { describe, expect, it } from 'vitest';
import { findTags, repoNames, toolFinder, type TagKind } from '../src/tag-rules.js';

const ALPHA = 'github.com/me/alpha';
const BETA = 'github.com/me/beta';
const tools = toolFinder([]);
const labels = (kind: TagKind, text: string, refs: string[] = [], project = ALPHA): string[] =>
  findTags({ project, text, refs }, tools, repoNames([ALPHA, BETA, 'local:notes']))
    .filter((t) => t.kind === kind)
    .map((t) => t.label)
    .sort();

describe('tools', () => {
  it('are found as whole words, whatever the case, and once each', () => {
    expect(labels('tool', 'Moved supabase to POSTGRES; Supabase and supabase/functions stay')).toEqual(['Postgres', 'Supabase']);
    expect(labels('tool', 'set SUPABASE_URL and VITE_SENTRY_DSN')).toEqual(['Sentry', 'Supabase', 'Vite']);
    expect(labels('tool', 'reactive railways, dockerized, invited')).toEqual([]);
  });

  it('take the longest name', () => {
    expect(labels('tool', 'GitHub  Actions ran, then React Native')).toEqual(['GitHub Actions', 'React Native']);
  });

  it('that are ordinary words count only as spelled', () => {
    expect(labels('tool', 'the slack in the swift plan has no notion of unity')).toEqual([]);
    expect(labels('tool', 'posted in Slack')).toEqual(['Slack']);
  });

  it('include the words the owner added, which win', () => {
    const own = toolFinder([{ word: 'tile server', label: 'Tiles' }, { word: 'codex', label: 'My Codex' }]);
    expect(own('the Tile Server and Codex').map((t) => t.label)).toEqual(['Tiles', 'My Codex']);
  });
});

describe('pull requests', () => {
  it('are found by number, in lists and ranges, for the session’s repository', () => {
    expect(labels('pr', 'PR 4 and PR #5, PRs #7, #8 and #9; PRs 11-13 merged, pull request 20.')).toEqual(
      [4, 5, 7, 8, 9, 11, 12, 13, 20].map((n) => `alpha PR ${n}`).sort(),
    );
  });

  it('by address or after another project’s name belong to that one', () => {
    expect(labels('pr', 'see https://github.com/Other/Repo/pull/12/files, beta PR 3 and `beta` PR #4')).toEqual(['Repo PR 12', 'beta PR 3', 'beta PR 4']);
  });

  it('need a repository, and a plain number', () => {
    expect(labels('pr', 'PR 4', [], 'local:notes')).toEqual([]);
    expect(labels('pr', 'PR 3.5 and PR 40% and the PR was fine')).toEqual([]);
  });

  it('do not fill in a range too long to be a list', () => {
    expect(labels('pr', 'PRs 1-900')).toEqual(['alpha PR 1', 'alpha PR 900']);
  });
});

describe('tickets', () => {
  it('are upper-case keys with a number, not standards and codecs', () => {
    expect(labels('ticket', 'APP-6611 fixes APP-12; UTF-8, SHA-256, ISO-8601, RFC-7231 and v-APP-99')).toEqual(['APP-12', 'APP-6611']);
  });
});

describe('links', () => {
  it('lose their query, fragment and closing punctuation', () => {
    expect(labels('link', 'docs at https://Docs.Example.com/Guide/?key=abc#top. and (https://example.com/a)')).toEqual(['docs.example.com/Guide', 'example.com/a']);
  });

  it('are left out when they hold an id, a sign-in or a local address', () => {
    const text =
      'https://hooks.example.com/services/T02AB3CD4/xYz91kLmN0pQrStUvWx7 https://user:pw@example.com/a http://localhost:3000/a http://10.0.0.1/a https://example.com/[REDACTED:key]';
    expect(labels('link', text)).toEqual([]);
  });

  it('name no tools or tickets by their path', () => {
    expect(labels('tool', 'https://example.com/docker/redis')).toEqual([]);
    expect(labels('ticket', 'https://example.com/browse/APP-77')).toEqual([]);
  });
});

describe('files', () => {
  it('come from the references, per project', () => {
    const refs = ['src/app.ts:42', '`package.json`', './docs/a.md', 'src\\win.kt', 'pnpm test', 'feature/login', 'example.com', 'https://example.com/a.js', '--flag.x', 'src/**/*.ts'];
    expect(labels('file', 'also mentions other/file.ts', refs)).toEqual(['docs/a.md', 'package.json', 'src/app.ts', 'src/win.kt']);
    const key = (project: string) => findTags({ project, text: '', refs: ['a.ts'] }, tools, new Map())[0]!.key;
    expect(key(ALPHA)).not.toBe(key(BETA));
  });
});
