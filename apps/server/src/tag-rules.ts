import { projectName } from './store.js';

/** What a tag stands for. `topic` is kept for tags a summary names itself; no rule here makes one. */
export type TagKind = 'tool' | 'pr' | 'ticket' | 'file' | 'link' | 'topic';

export interface FoundTag {
  kind: TagKind;
  /** The same thing written two ways has one key. */
  key: string;
  label: string;
}

/** Raise this when a rule below changes, so stored sessions are tagged again. */
export const RULES_VERSION = 1;

/** Tools and services by the words that name them. */
const TOOLS: Record<string, string[]> = {
  'Admob': ['admob'],
  'Android': ['android'],
  'Anthropic API': ['anthropic', 'anthropic api'],
  'App Store': ['app store', 'app store connect', 'testflight'],
  'AWS': ['aws', 'amazon web services', 'cloudfront', 'aws lambda'],
  'Azure': ['azure'],
  'Bluetooth': ['bluetooth', 'ble'],
  'Caddy': ['caddy', 'caddyfile'],
  'Claude Code': ['claude code'],
  'Cloudflare': ['cloudflare', 'cloudflare r2', 'wrangler'],
  'Codex': ['codex'],
  'Crashlytics': ['crashlytics'],
  'Datadog': ['datadog'],
  'Django': ['django'],
  'Docker': ['docker', 'dockerfile', 'docker compose', 'docker-compose'],
  'Drizzle': ['drizzle', 'drizzle-kit'],
  'Electron': ['electron'],
  'Elasticsearch': ['elasticsearch'],
  'Express': ['express.js', 'expressjs'],
  'FastAPI': ['fastapi'],
  'ffmpeg': ['ffmpeg'],
  'Figma': ['figma'],
  'Firebase': ['firebase', 'firestore'],
  'Flutter': ['flutter'],
  'Gemini': ['gemini'],
  'GitHub': ['github'],
  'GitHub Actions': ['github actions', 'actions workflow'],
  'GitLab': ['gitlab'],
  'Gmail': ['gmail'],
  'Godot': ['godot', 'gdscript'],
  'Google AI Studio': ['ai studio'],
  'Google Cloud': ['google cloud', 'gcp', 'cloud run'],
  'Google Drive': ['google drive'],
  'Google Play': ['google play', 'play store', 'play console'],
  'Google Sheets': ['google sheet', 'google sheets'],
  'Gradle': ['gradle', 'gradlew'],
  'Grafana': ['grafana'],
  'GraphQL': ['graphql'],
  'iOS': ['ios'],
  'Jetpack Compose': ['jetpack compose'],
  'Jira': ['jira'],
  'Kafka': ['kafka'],
  'Kotlin': ['kotlin'],
  'Kotlin Multiplatform': ['kotlin multiplatform', 'kmp'],
  'Kubernetes': ['kubernetes', 'kubectl'],
  'Laravel': ['laravel'],
  'LaunchDarkly': ['launchdarkly'],
  'MCP': ['mcp', 'model context protocol'],
  'MongoDB': ['mongodb', 'mongoose'],
  'MySQL': ['mysql'],
  'n8n': ['n8n'],
  'Neon': ['neon postgres', 'neon database', 'neon.tech'],
  'NestJS': ['nestjs'],
  'Netlify': ['netlify'],
  'Next.js': ['next.js', 'nextjs'],
  'nginx': ['nginx'],
  'Node.js': ['node.js', 'nodejs'],
  'OAuth': ['oauth'],
  'OpenAI': ['openai', 'chatgpt'],
  'Phaser': ['phaser'],
  'Playwright': ['playwright'],
  'Postgres': ['postgres', 'postgresql', 'psql'],
  'PostHog': ['posthog'],
  'Prisma': ['prisma'],
  'Python': ['python'],
  'Railway': ['railway'],
  'React': ['react'],
  'React Native': ['react native'],
  'Redis': ['redis'],
  'Room': ['room database', 'androidx.room'],
  'S3': ['s3'],
  'Sentry': ['sentry'],
  'Spring Boot': ['spring boot'],
  'SQLite': ['sqlite', 'fts5'],
  'Stripe': ['stripe'],
  'Supabase': ['supabase'],
  'SwiftUI': ['swiftui'],
  'Tailscale': ['tailscale'],
  'Tailwind': ['tailwind', 'tailwindcss'],
  'Terraform': ['terraform'],
  'Three.js': ['three.js', 'threejs'],
  'TypeScript': ['typescript'],
  'Vercel': ['vercel'],
  'Vite': ['vite'],
  'Vitest': ['vitest'],
  'Vue': ['vue', 'vue.js'],
  'WebSocket': ['websocket', 'websockets'],
  'Windows': ['windows'],
  'WSL': ['wsl'],
  'Xcode': ['xcode'],
};
/** Tools whose name is also an ordinary word: only the exact spelling counts. */
const EXACT: Record<string, string> = { Blender: 'Blender', Notion: 'Notion', Rust: 'Rust', Slack: 'Slack', Swift: 'Swift', Unity: 'Unity' };

/** A word the owner added, and the tool it names. */
export interface ToolWord {
  word: string;
  label: string;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
const wordsOf = (list: string[], flags: string): RegExp =>
  // The longest first, so "github actions" is not read as "github". An underscore ends a word: SUPABASE_URL names Supabase.
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...list].sort((a, b) => b.length - a.length).map(escapeRe).join('|')})(?![\\p{L}\\p{N}])`, flags);

export type ToolFinder = (text: string) => FoundTag[];

export const toolTag = (label: string): FoundTag => ({ kind: 'tool', key: label.toLowerCase(), label });

/** Finds tools in a text by the built-in words and the owner's own, which win where both have one. */
export function toolFinder(own: ToolWord[]): ToolFinder {
  const names = new Map<string, string>();
  for (const [label, words] of Object.entries(TOOLS)) for (const w of words) names.set(w, label);
  for (const w of own) names.set(w.word.toLowerCase(), w.label);
  const any = wordsOf([...names.keys()], 'giu');
  const exact = wordsOf(Object.keys(EXACT), 'gu');
  return (text) => {
    const found = new Set<string>();
    for (const m of text.matchAll(any)) found.add(names.get(m[0].toLowerCase().replace(/\s+/g, ' '))!);
    for (const m of text.matchAll(exact)) found.add(EXACT[m[0]]!);
    return [...found].map(toolTag);
  };
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]}|]+/gi;
const PR_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d{1,6})(?:\/|$)/;
/** "PR 45", "PR #45", "PRs 38-42", "PRs #96, #97 and #99", with the word before it, which may name another project. */
const PR_WORDS = /(?:(?<![\w./-])([\w.-]+)[`'"]?\s+)?\b(?:PRs?|pull requests?)\s+(#?\d{1,5}(?:(?:\s*[-–,&]\s*|\s+(?:to|and)\s+|,\s+and\s+)#?\d{1,5})*)(?![\w%]|\.\d)/gi;
/** A range longer than this is not a list of pull requests anyone would mean. */
const MAX_RANGE = 20;
const TICKET = /(?<![\p{L}\p{N}_/-])([A-Z][A-Z0-9]{2,9})-(\d{2,6})(?![\p{L}\p{N}-]|\.\d)/gu;
const NOT_TICKETS = new Set(['UTF', 'SHA', 'ISO', 'RFC', 'AES', 'CVE', 'GPT', 'RSA', 'HTTP', 'API', 'UTC', 'GMT', 'MP3', 'MP4', 'COVID', 'IEEE', 'ANSI', 'ASCII', 'EAN', 'HMAC', 'JDK', 'JVM', 'SDK', 'IOS', 'CARD', 'ERR', 'ERROR', 'EXIT', 'PORT', 'TIER', 'STEP', 'PHASE', 'PART', 'WAVE', 'LEVEL']);

const isRepo = (project: string): boolean => /^[^/:]+\.[^/:]+\/[^/]+\/.+/.test(project);

function numbers(list: string): number[] {
  const out: number[] = [];
  for (const m of list.matchAll(/#?(\d+)(?:(?:\s*[-–]\s*|\s+to\s+)#?(\d+))?/g)) {
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (to < from || to - from > MAX_RANGE) out.push(from, ...(m[2] === undefined ? [] : [to]));
    else for (let n = from; n <= to; n++) out.push(n);
  }
  return out;
}

const prTag = (repo: string, n: number): FoundTag => ({ kind: 'pr', key: `${repo.toLowerCase()}#${n}`, label: `${projectName(repo)} PR ${n}` });

/** An id or token someone could use: an address that holds one is never kept as a tag. */
const opaque = (segment: string): boolean => segment.length >= 20 && /\d/.test(segment) && /[a-z]/i.test(segment) && !/[-_.][a-z]{3,}[-_.]/i.test(segment);

function linkTag(raw: string): FoundTag | null {
  let u: URL;
  try {
    u = new URL(raw.replace(/[.,;:!?*]+$/, ''));
  } catch {
    return null;
  }
  const host = u.host.toLowerCase();
  if (!host.includes('.') || /^[\d.:]+$/.test(host) || u.username !== '' || u.password !== '') return null;
  const pr = host === 'github.com' ? PR_PATH.exec(u.pathname) : null;
  if (pr) return prTag(`github.com/${pr[1]}/${pr[2]}`, Number(pr[3]));
  if (u.pathname.split('/').some(opaque)) return null;
  // The query and fragment are left out: they can hold a session or a key.
  const address = `${host}${u.pathname.replace(/\/+$/, '')}`;
  return { kind: 'link', key: address, label: address };
}

const HOST_ENDINGS = /\.(com|org|net|io|dev|app|ai|co|me|id|site|xyz)$/i;

function fileTag(ref: string, project: string): FoundTag | null {
  const path = ref.trim().replace(/^`|`$/g, '').replace(/:\d+(?:[-:]\d+)?$/, '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.length > 200 || /[\s*<>|"'=;,(){}]/.test(path) || /^[-@$]/.test(path) || path.includes('://')) return null;
  // A branch such as feature/login has no file ending; example.com has one, but names a site.
  if (!/[^/]\.[a-z][a-z0-9]{0,9}$/i.test(path) || (!path.includes('/') && HOST_ENDINGS.test(path))) return null;
  return { kind: 'file', key: `${project}#${path}`, label: path };
}

export interface TagSource {
  project: string;
  /** The title and the summary, already cleaned of secrets when they were stored. */
  text: string;
  /** The files, commands and links the summary lists. */
  refs: string[];
}

/** Everything the rules find in one session. `repos` maps a project's name to its key, for a pull request of another project. */
export function findTags(s: TagSource, tools: ToolFinder, repos: Map<string, string>): FoundTag[] {
  const found = new Map<string, FoundTag>();
  const add = (t: FoundTag | null): void => {
    if (t !== null && !/REDACTED|····/.test(t.key)) found.set(`${t.kind} ${t.key}`, t);
  };
  for (const m of s.text.matchAll(URL_RE)) add(linkTag(m[0]));
  // Addresses are done: a word or a number inside one names nothing else.
  const text = s.text.replace(URL_RE, (u) => (/github\.com/i.test(u) ? ' ' : ` ${u.split('/')[2] ?? ''} `));
  for (const t of tools(text)) add(t);
  for (const m of text.matchAll(PR_WORDS)) {
    const repo = repos.get((m[1] ?? '').toLowerCase()) ?? (isRepo(s.project) ? s.project : null);
    if (repo !== null) for (const n of numbers(m[2]!)) add(prTag(repo, n));
  }
  for (const m of text.matchAll(TICKET)) if (!NOT_TICKETS.has(m[1]!)) add({ kind: 'ticket', key: m[0].toLowerCase(), label: m[0] });
  for (const r of s.refs) add(fileTag(r, s.project));
  return [...found.values()];
}

/** The projects that are repositories, by name. A name two of them share is left out. */
export function repoNames(keys: string[]): Map<string, string> {
  const out = new Map<string, string | null>();
  for (const k of keys.filter(isRepo)) {
    const name = projectName(k).toLowerCase();
    out.set(name, out.has(name) ? null : k);
  }
  return new Map([...out].filter((e): e is [string, string] => e[1] !== null));
}
