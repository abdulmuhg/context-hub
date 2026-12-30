import { escapeHtml } from './html.js';

// A private-use pair that cannot appear in escaped text, used to park finished fragments
// (code spans, anchors) so later passes cannot reach into them.
const OPEN = '';
const CLOSE = '';

// One level of balanced parentheses is allowed inside a link target, so `(x)` in a URL survives.
const LINK = /\[([^\]\n]+)\]\(\s*((?:[^()\s]|\([^()\s]*\))*)\s*\)/g;

function inline(escaped: string): string {
  const parked: string[] = [];
  const park = (html: string): string => {
    parked.push(html);
    return `${OPEN}${parked.length - 1}${CLOSE}`;
  };
  const bold = (s: string): string => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  let s = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => park(`<code>${code}</code>`));
  // The target is already escaped, so it cannot close the attribute. Only http(s) becomes an anchor.
  s = s.replace(LINK, (_m, text: string, url: string) =>
    /^https?:\/\//i.test(url) ? park(`<a href="${url}" rel="noopener noreferrer">${bold(text)}</a>`) : bold(text),
  );
  s = bold(s);
  // Parked fragments may hold earlier parked fragments (a code span in link text), so restore until none are left.
  const restore = new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g');
  while (s.includes(OPEN)) s = s.replace(restore, (_m, i: string) => parked[Number(i)] ?? '');
  return s;
}

const cells = (row: string): string[] =>
  row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, '|').trim());
const isRow = (line: string | undefined): line is string => line?.trimStart().startsWith('|') === true;
const isDivider = (line: string | undefined): boolean => isRow(line) && cells(line).every((c) => /^:?-+:?$/.test(c));

/**
 * Renders stored Markdown as HTML. The text is escaped first, so nothing in it can become a tag;
 * the few constructs below are then built from the escaped text. Supported: `#` to `####`
 * headings, paragraphs, one-level `-`/`*` lists, `**bold**`, `` `code` `` and http(s) links.
 * Any other link shows its text only.
 *
 * `document` is for text people wrote or read at length (documents, notes, answers). It adds fenced
 * code, tables, numbered lists and wrapped list items, and lowers each heading one level, because
 * the page around it has the `h1`.
 */
export function renderMarkdown(md: string, opts: { document?: boolean } = {}): string {
  const doc = opts.document === true;
  const lines = escapeHtml(md.replace(/[\0]/g, '')).split(/\r?\n/);
  const out: string[] = [];
  let para: string[] = [];
  let items: string[] = [];
  let list: 'ul' | 'ol' = 'ul';

  const endPara = (): void => {
    if (para.length > 0) out.push(`<p>${inline(para.join(' '))}</p>`);
    para = [];
  };
  const endList = (): void => {
    if (items.length > 0) out.push(`<${list}>${items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list}>`);
    items = [];
  };
  const addItem = (kind: 'ul' | 'ol', text: string): void => {
    endPara();
    if (kind !== list) endList();
    list = kind;
    items.push(text);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = doc ? /^\s*(`{3,}|~{3,})/.exec(line)?.[1] : undefined;
    if (fence !== undefined) {
      endPara();
      endList();
      const code: string[] = [];
      for (i++; i < lines.length && !(lines[i]!.trim().startsWith(fence) && /^[`~]+$/.test(lines[i]!.trim())); i++) code.push(lines[i]!);
      out.push(`<pre><code>${code.join('\n')}</code></pre>`);
      continue;
    }
    if (doc && isRow(line) && isDivider(lines[i + 1])) {
      endPara();
      endList();
      const row = (tag: 'th' | 'td', text: string): string => `<tr>${cells(text).map((c) => `<${tag}>${inline(c)}</${tag}>`).join('')}</tr>`;
      const body: string[] = [];
      let next = i + 2;
      for (; isRow(lines[next]); next++) body.push(row('td', lines[next]!));
      out.push(`<div class="table-wrap"><table><thead>${row('th', line)}</thead><tbody>${body.join('')}</tbody></table></div>`);
      i = next - 1;
      continue;
    }
    const heading = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    const item = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
    const numbered = doc ? /^\s*\d{1,9}[.)]\s+(.+?)\s*$/.exec(line) : null;
    if (heading) {
      endPara();
      endList();
      const n = heading[1]!.length + (doc ? 1 : 0);
      out.push(`<h${n}>${inline(heading[2]!)}</h${n}>`);
    } else if (item) {
      addItem('ul', item[1]!);
    } else if (numbered) {
      addItem('ol', numbered[1]!);
    } else if (line.trim() === '') {
      endPara();
      endList();
    } else if (doc && items.length > 0 && /^\s/.test(line)) {
      items.push(`${items.pop()!} ${line.trim()}`);
    } else {
      endList();
      para.push(line.trim());
    }
  }
  endPara();
  endList();
  return out.join('\n');
}
