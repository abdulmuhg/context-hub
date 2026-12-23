import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { emptyRaw, isFileEntry, pushText, sessionFile, type RawSession, type SessionFile } from './adapters/types.js';
import { Fail } from './errors.js';

/** The project imported Gemini chats go to unless another is named. */
export const GEMINI_PROJECT = 'local:gemini';

/** Prompts with no conversation link are one chat until a pause this long. */
const CHAT_GAP_MS = 60 * 60 * 1000;
const EXPORT_NAME = 'MyActivity.json';
const SEARCH_DEPTH = 4;
const CHAT_LINK = /gemini\.google\.com\/(?:u\/\d+\/)?app\/(?:c\/)?([A-Za-z0-9_-]{6,})/;
const STORE_VERSION = 1;

interface Turn {
  ts: string;
  prompt: string;
  response: string;
}

interface StoredChat {
  version: number;
  id: string;
  project: string;
  turns: Turn[];
}

export interface GeminiImport {
  file: string;
  project: string;
  chats: number;
  created: number;
  updated: number;
  unchanged: number;
  prompts: number;
  /** Prompts whose reply the export left out. */
  noReply: number;
  /** Records that are not a prompt, such as feedback or settings. */
  skipped: number;
  /** Chats rebuilt from timing alone, because their records carry no conversation link. */
  grouped: number;
}

function storeDir(hubDir: string): string {
  return join(hubDir, 'imports', 'gemini');
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

const BLOCK_END = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'tr', 'table', 'ul', 'ol', 'blockquote']);
const HIDDEN = new Set(['script', 'style']);

/** The readable text of a reply, which the export stores as HTML. Read tag by tag, so no tag survives in pieces. */
function htmlToText(html: string): string {
  let text = '';
  let hidden: string | null = null;
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf('<', i);
    if (open === -1) {
      if (hidden === null) text += html.slice(i);
      break;
    }
    if (hidden === null) text += html.slice(i, open);
    const close = html.indexOf('>', open);
    if (close === -1) {
      if (hidden === null) text += html.slice(open);
      break;
    }
    const tag = /^<\s*(\/?)\s*([a-z0-9]+)/i.exec(html.slice(open, close + 1));
    i = close + 1;
    if (!tag) continue;
    const ending = tag[1] === '/';
    const name = tag[2]!.toLowerCase();
    if (hidden !== null) {
      if (ending && name === hidden) hidden = null;
      continue;
    }
    if (!ending && HIDDEN.has(name)) hidden = name;
    else if (name === 'br') text += '\n';
    else if (name === 'li' && !ending) text += '\n- ';
    else if (ending && BLOCK_END.has(name)) text += '\n';
  }
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Every string under the keys called "text", in order; for the serialised request and reply of newer records. */
function textsIn(value: unknown, out: string[]): void {
  if (Array.isArray(value)) for (const v of value) textsIn(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'text' && typeof v === 'string') out.push(v);
      else textsIn(v, out);
    }
  }
}

function serialisedText(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const out: string[] = [];
    textsIn(JSON.parse(value), out);
    return out.length > 0 ? out.join('\n') : value;
  } catch {
    return value;
  }
}

/** The prompt and reply of one activity record, or null when it is not a prompt. */
function readRecord(r: any): { prompt: string; response: string } | null {
  let prompt = '';
  let response = '';
  if (Array.isArray(r?.details)) {
    for (const d of r.details) {
      if (d?.name === 'Request' && typeof d.value === 'string') prompt = d.value;
      if (d?.name === 'Response' && typeof d.value === 'string') response = d.value;
    }
  }
  if (Array.isArray(r?.userInteractions)) {
    for (const u of r.userInteractions) {
      const i = u?.userInteraction ?? u;
      if (!prompt) prompt = serialisedText(i?.request);
      if (!response) response = serialisedText(i?.response);
    }
  }
  const title = typeof r?.title === 'string' ? r.title.trim() : '';
  if (!prompt && /^Prompted\s/.test(title)) prompt = title.replace(/^Prompted\s+/, '');
  if (!response && Array.isArray(r?.safeHtmlItem)) {
    response = r.safeHtmlItem.map((h: any) => (typeof h?.html === 'string' ? htmlToText(h.html) : '')).filter(Boolean).join('\n\n');
  }
  // An export in another language words "Prompted" its own way; a record with a reply is still a prompt.
  if (!prompt && response && title) prompt = title;
  if (!prompt) return null;
  const files = Array.isArray(r?.attachedFiles) ? r.attachedFiles.filter((f: unknown) => typeof f === 'string') : [];
  if (files.length > 0) prompt = `${prompt}\n\n(Attached: ${files.join(', ')})`;
  return { prompt: prompt.trim(), response: response.trim() };
}

function compactTime(iso: string): string {
  return iso.replace(/[-:]/g, '').replace(/\.\d+/, '');
}

/** Groups the records into chats: by their conversation link where they have one, by timing otherwise. */
function chatsOf(records: unknown[]): { chats: Map<string, Turn[]>; skipped: number; grouped: number } {
  const chats = new Map<string, Turn[]>();
  const loose: Turn[] = [];
  let skipped = 0;
  for (const r of records) {
    const time = (r as any)?.time;
    const parsed = typeof time === 'string' ? Date.parse(time) : Number.NaN;
    const turn = readRecord(r);
    if (!turn || Number.isNaN(parsed)) {
      skipped++;
      continue;
    }
    const t: Turn = { ts: new Date(parsed).toISOString(), ...turn };
    const link = CHAT_LINK.exec(String((r as any)?.titleUrl ?? ''))?.[1];
    if (link) chats.set(`c-${link}`, [...(chats.get(`c-${link}`) ?? []), t]);
    else loose.push(t);
  }
  loose.sort((a, b) => a.ts.localeCompare(b.ts));
  let grouped = 0;
  let current: Turn[] = [];
  for (const t of loose) {
    const last = current[current.length - 1];
    if (!last || Date.parse(t.ts) - Date.parse(last.ts) > CHAT_GAP_MS) {
      current = [];
      chats.set(`t-${compactTime(t.ts)}`, current);
      grouped++;
    }
    current.push(t);
  }
  for (const turns of chats.values()) turns.sort((a, b) => a.ts.localeCompare(b.ts));
  return { chats, skipped, grouped };
}

function findExport(dir: string, depth: number, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) findExport(p, depth - 1, out);
    else if (entry.name === EXPORT_NAME && isFileEntry(dir, entry)) out.push(p);
  }
}

/** The export file itself, found in an unzipped Takeout folder when given one. */
export function locateGeminiExport(path: string): string {
  if (!existsSync(path)) throw new Fail(`${path} does not exist.`);
  const ext = extname(path).toLowerCase();
  if (ext === '.zip' || ext === '.tgz' || ext === '.gz') throw new Fail(`${path} is still packed. Unzip it first, then pass the folder it unpacks to.`);
  if (ext === '.html') {
    throw new Fail(`${path} is the HTML version of the export. Export again with My Activity's format set to JSON, then pass MyActivity.json.`);
  }
  if (!statSync(path).isDirectory()) return path;
  const found: string[] = [];
  findExport(path, SEARCH_DEPTH, found);
  const gemini = found.filter((p) => /gemini/i.test(basename(dirname(p))));
  const pick = gemini.length === 1 ? gemini : found;
  if (pick.length === 1) return pick[0]!;
  if (pick.length === 0) {
    throw new Fail(`No ${EXPORT_NAME} under ${path}. In Takeout, pick My Activity > Gemini Apps with the format set to JSON.`);
  }
  throw new Fail(`More than one ${EXPORT_NAME} under ${path}. Pass the one for Gemini Apps:\n${pick.map((p) => `  ${p}`).join('\n')}`);
}

/**
 * Turns a Gemini Apps export into one file per chat in the collector's folder, where `hub sync`
 * finds them. A chat already imported is rewritten only when it changed, and is kept when a later
 * export no longer has it, since Google drops old activity after a while.
 */
export function importGemini(path: string, hubDir: string, project: string): GeminiImport {
  const file = locateGeminiExport(path);
  let records: unknown;
  try {
    records = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Fail(`${file} is not valid JSON (${(e as Error).message}).`);
  }
  if (!Array.isArray(records)) throw new Fail(`${file} is not a Gemini Apps activity export: it should hold a list of records.`);
  const { chats, skipped, grouped } = chatsOf(records);

  const dir = storeDir(hubDir);
  mkdirSync(dir, { recursive: true });
  const report: GeminiImport = { file, project, chats: chats.size, created: 0, updated: 0, unchanged: 0, prompts: 0, noReply: 0, skipped, grouped };
  for (const [id, turns] of chats) {
    report.prompts += turns.length;
    report.noReply += turns.filter((t) => t.response === '').length;
    const stored: StoredChat = { version: STORE_VERSION, id, project, turns };
    const text = `${JSON.stringify(stored, null, 1)}\n`;
    const target = join(dir, `${id}.json`);
    const before = existsSync(target) ? readFileSync(target, 'utf8') : null;
    if (before === text) {
      report.unchanged++;
      continue;
    }
    writeFileSync(target, text, { mode: 0o600 });
    if (before === null) report.created++;
    else report.updated++;
  }
  return report;
}

/** The imported chats, each filed under the project it was imported for. */
export function discoverGemini(hubDir: string, errors: string[]): SessionFile[] {
  const dir = storeDir(hubDir);
  if (!existsSync(dir)) return [];
  const out: SessionFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json') || !isFileEntry(dir, entry)) continue;
    const path = join(dir, entry.name);
    try {
      const stored = JSON.parse(readFileSync(path, 'utf8')) as StoredChat;
      if (typeof stored.project !== 'string' || typeof stored.id !== 'string') throw new Error('missing project or id');
      out.push({ ...sessionFile('gemini', path, stored.id, null), project_key: stored.project });
    } catch (e) {
      errors.push(`gemini:${basename(entry.name, '.json')}: ${(e as Error).message}`);
    }
  }
  return out;
}

export function readGemini(file: SessionFile): RawSession {
  const raw = emptyRaw(file);
  const stored = JSON.parse(readFileSync(file.path, 'utf8')) as StoredChat;
  for (const t of stored.turns) {
    pushText(raw, 'user', t.ts, t.prompt);
    pushText(raw, 'assistant', t.ts, t.response);
  }
  return raw;
}
