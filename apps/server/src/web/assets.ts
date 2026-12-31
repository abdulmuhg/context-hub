import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { securityHeaders } from './html.js';
import { LANDING_CSS } from './landing-css.js';
import { ICON_SVG, iconPng } from './icon.js';

// Everything the pages look like and do lives here, because the Content-Security-Policy
// allows no inline style or script. Both files are served as-is, with no build step.

// No web fonts are loaded: every page stays on this host, so no visitor's address goes to a font CDN.
// Inter and JetBrains Mono are used where the computer has them; otherwise the system's own UI and
// monospace fonts. JetBrains Mono (or the fallback) is only for things that are code (keys, ids, versions).
const CSS = `/* context-hub dashboard: the activity workbench */
:root {
  color-scheme: light;
  --bg: #F6F6F4;
  --ink: #18181B;
  --card: #FFFFFF;
  --hairline: #E4E2DF;
  --muted: #6B655F;
  --chip: #EFEEEB;
  --success: #15704A;
  --warn: #8F5300;
  --read: #1D5FB8;
  --bar: #C9C5BF;
  --danger: #B42318;
  --radius: 10px;
  --radius-sm: 6px;
  --font-text: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #111110;
    --ink: #F2F2EF;
    --card: #1A1A18;
    --hairline: #2A2A27;
    --muted: #A19B95;
    --chip: #242422;
    --success: #45B981;
    --warn: #EBA944;
    --read: #7DB0F5;
    --bar: #3A3A36;
    --danger: #F04438;
  }
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #F6F6F4;
  --ink: #18181B;
  --card: #FFFFFF;
  --hairline: #E4E2DF;
  --muted: #6B655F;
  --chip: #EFEEEB;
  --success: #15704A;
  --warn: #8F5300;
  --read: #1D5FB8;
  --bar: #C9C5BF;
  --danger: #B42318;
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #111110;
  --ink: #F2F2EF;
  --card: #1A1A18;
  --hairline: #2A2A27;
  --muted: #A19B95;
  --chip: #242422;
  --success: #45B981;
  --warn: #EBA944;
  --read: #7DB0F5;
  --bar: #3A3A36;
  --danger: #F04438;
}

/* One type scale, used the same way on every page:
   page title 20/600, section title 14/600, labels and table headers 12/500 muted,
   body and cells 14/400, big figures 20/600. */
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-text);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, h4 { line-height: 1.3; font-weight: 600; }
h1 { font-size: 20px; letter-spacing: -0.01em; margin: 0 0 16px; }
h2 { font-size: 14px; margin: 0 0 12px; }
h3, h4 { font-size: 14px; margin: 1.2em 0 0.4em; }
p, ul { margin: 0 0 12px; }
ul { padding-left: 1.2em; }
li + li { margin-top: 4px; }
a { color: inherit; text-decoration-color: var(--hairline); text-underline-offset: 3px; }
a:hover { text-decoration-color: currentColor; }
code, .mono { font-family: var(--font-mono); font-size: 12.5px; }
code { background: var(--chip); padding: 1px 5px; border-radius: 4px; }
time { font-variant-numeric: tabular-nums; white-space: nowrap; }
time .ago { color: var(--muted); }
time .ago::before { content: "\\00a0\\00b7\\00a0"; }
td time .ago { display: block; font-size: 12.5px; }
td time .ago::before { content: none; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 16px; }
.code-value { font-family: var(--font-text); font-size: 28px; letter-spacing: 0.12em; font-weight: 600; margin: 0 0 8px; }
.copyline { font-family: var(--font-mono); font-size: 12.5px; background: var(--chip); border-radius: 4px; padding: 8px 10px; margin: 0 0 8px; overflow-x: auto; user-select: all; }
.muted { color: var(--muted); }
.copyrow { display: flex; gap: 8px; align-items: flex-start; }
.copyrow .copyline { flex: 1; min-width: 0; }
.line-heading { font-size: 14px; margin: 16px 0 6px; }
.copybtn, .jsonly { display: none; }
html.js .copybtn { display: inline-block; }
html.js .jsonly { display: block; }
html.js .nojs { display: none; }
.ok { color: var(--success); }
.bad { color: var(--danger); }
.intro { color: var(--muted); margin: -10px 0 16px; }
.page-head { margin: 0 0 16px; }
.page-head .intro { margin: -10px 0 0; }
.tag, .flag {
  display: inline-block;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  padding: 0 7px;
  border-radius: 4px;
  background: var(--chip);
  color: var(--ink);
  margin-right: 8px;
  white-space: nowrap;
}
.flag { margin: 0 0 0 6px; }
.flag.warn { color: var(--warn); }

:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }

button, .button {
  font: inherit;
  font-weight: 500;
  color: var(--ink);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
  padding: 0 14px;
  cursor: pointer;
  min-height: 36px;
}
button:hover, .button:hover { border-color: var(--muted); }
button.danger { color: var(--danger); }
button.quiet { background: transparent; color: var(--muted); }
button.quiet:hover { color: var(--ink); }
.icon-button { width: 36px; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
.icon-button svg { width: 18px; height: 18px; }
/* The theme button shows where a click goes: a moon in light mode, a sun in dark mode. */
.icon-sun { display: none; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .icon-sun { display: block; }
  :root:not([data-theme="light"]) .icon-moon { display: none; }
}
:root[data-theme="dark"] .icon-sun { display: block; }
:root[data-theme="dark"] .icon-moon { display: none; }
input[type="text"], input[type="search"], select {
  font: inherit;
  color: var(--ink);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
  padding: 0 12px;
  min-height: 36px;
  max-width: 100%;
}

.card {
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  padding: 20px;
  margin: 0 0 16px;
}
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--hairline); vertical-align: top; }
th { color: var(--muted); font-weight: 500; font-size: 12px; padding-top: 0; white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
th:first-child, td:first-child { padding-left: 0; }
th:last-child, td:last-child { padding-right: 0; }
td.name { font-weight: 500; }
.rename { display: flex; gap: 6px; margin-top: 6px; font-weight: 400; }
.rename input[type="text"] { min-width: 0; width: 180px; padding: 4px 8px; font-size: 13px; }
.rename button { padding: 4px 10px; font-size: 13px; }
td .sub { display: block; color: var(--muted); font-size: 12.5px; font-weight: 400; margin-top: 2px; }
td .sub.mono { font-size: 12px; }
.table-wrap { overflow-x: auto; }
th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }

/* The sidebar: name, the pages with their icons, then theme and Sign out at the bottom. */
.shell { display: grid; grid-template-columns: 224px minmax(0, 1fr); min-height: 100vh; }
.sidebar {
  position: sticky;
  top: 0;
  height: 100vh;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding: 20px 12px 16px;
  background: var(--card);
  border-right: 1px solid var(--hairline);
}
.brand { display: flex; align-items: center; gap: 10px; padding: 0 8px; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; text-decoration: none; white-space: nowrap; }
.brand-mark {
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 8px;
  background: var(--ink);
  color: var(--card);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
}
.nav { display: flex; flex-direction: column; gap: 2px; }
.nav a {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
  padding: 0 10px;
  border-radius: 8px;
  color: var(--muted);
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
}
.nav a:hover { color: var(--ink); background: var(--chip); }
.nav a[aria-current="page"] { color: var(--ink); background: var(--chip); }
.nav svg, .sign-out svg { width: 18px; height: 18px; flex: none; }
.sidebar-foot { margin-top: auto; display: flex; align-items: center; gap: 4px; }
.sidebar-foot form { margin: 0; }
.sign-out { display: inline-flex; align-items: center; gap: 8px; border-color: transparent; }
.content { max-width: 1280px; margin: 0 auto; padding: 24px 32px; width: 100%; box-sizing: border-box; min-width: 0; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--bar); flex: none; display: inline-block; }
.dot.ok { background: var(--success); }
.dot.warn { background: var(--warn); }
.dot.bad { background: var(--danger); }

.workbench { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 16px; align-items: start; }
.feed-card { padding: 16px 20px 8px; }
.feed-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 0 0 8px; }
.feed-head h2 { margin: 0 auto 0 0; }
.feed-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.chips { display: flex; gap: 4px; }
.chips a {
  padding: 4px 12px;
  border-radius: 999px;
  text-decoration: none;
  color: var(--muted);
  font-weight: 500;
}
.chips a:hover { color: var(--ink); }
.chips a[aria-current="page"] { color: var(--ink); background: var(--chip); }
.project-pick { display: flex; gap: 6px; margin: 0; }
.project-pick select { min-height: 32px; max-width: 220px; }
/* The project picker: a button that opens a searchable list in the dashboard's own style. */
.picker { position: relative; }
.picker-native { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; opacity: 0; pointer-events: none; }
.picker-button { display: inline-flex; align-items: center; gap: 8px; min-height: 32px; max-width: 220px; padding: 0 10px 0 12px; }
.picker-button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.picker-button::after { content: "\\25be"; color: var(--muted); font-size: 11px; }
.picker.open .picker-button { border-color: var(--muted); }
.picker-pop {
  position: absolute;
  z-index: 5;
  right: 0;
  top: calc(100% + 6px);
  width: 280px;
  max-width: calc(100vw - 32px);
  background: var(--card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
  padding: 8px;
  box-sizing: border-box;
}
.picker-search { width: 100%; box-sizing: border-box; min-height: 34px; margin-bottom: 6px; }
.picker-list { list-style: none; margin: 0; padding: 0; max-height: 320px; overflow-y: auto; }
.picker-group { padding: 8px 8px 4px; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
.picker-more { all: unset; cursor: pointer; font: inherit; color: var(--muted); }
.picker-more:not(:disabled)::after { content: " \\25b8"; }
.picker-more:hover:not(:disabled), .picker-more:focus-visible { color: var(--ink); }
.picker-option { display: flex; align-items: baseline; gap: 8px; padding: 7px 8px; border-radius: var(--radius-sm); cursor: pointer; }
.picker-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.picker-hint { margin-left: auto; font-size: 12px; color: var(--muted); white-space: nowrap; }
.picker-option.active, .picker-option:hover { background: var(--chip); }
.picker-option[aria-selected="true"] { font-weight: 600; }
.picker-option[aria-selected="true"]::after { content: "\\2713"; margin-left: auto; padding-left: 8px; }
.picker-option[aria-selected="true"] .picker-hint { margin-left: 0; }
.picker-none { margin: 6px 8px; color: var(--muted); }
.feed { list-style: none; padding: 0; margin: 0; }
.feed li + li { margin-top: 0; }
.feed-day {
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 14px 0 6px;
}
.feed-row {
  display: grid;
  grid-template-columns: 64px 22px minmax(0, 1fr) minmax(0, 160px) minmax(0, 140px);
  gap: 12px;
  align-items: baseline;
  padding: 9px 0;
  border-top: 1px solid var(--hairline);
}
.feed-day + .feed-row { border-top: 0; }
.feed-burst { border-top: 1px solid var(--hairline); }
.feed-day + .feed-burst { border-top: 0; }
.feed-burst summary.feed-row { border-top: 0; cursor: pointer; list-style: none; }
.feed-burst summary.feed-row::-webkit-details-marker { display: none; }
.feed-burst summary .feed-what b::after { content: " \\25b8"; color: var(--muted); font-weight: 400; }
.feed-burst details[open] summary .feed-what b::after { content: " \\25be"; }
.feed-inner { margin: 0 0 8px 34px; padding-left: 12px; border-left: 2px solid var(--hairline); }
.feed-inner .feed-row { padding: 6px 0; }
.feed-inner .feed-row:first-child { border-top: 0; }
.feed-time { font-family: var(--font-mono); font-size: 12.5px; color: var(--muted); }
.feed-dir { align-self: center; display: inline-flex; }
.feed-dir svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.feed-row.in .feed-dir { color: var(--success); }
.feed-row.out .feed-dir { color: var(--read); }
.feed-what { min-width: 0; overflow-wrap: anywhere; }
.feed-what b { font-weight: 600; }
.feed-project, .feed-by { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.feed-by .sub { color: var(--muted); margin-left: 6px; font-size: 12.5px; }
.feed-foot { margin: 8px 0; padding-top: 8px; border-top: 1px solid var(--hairline); }
.empty { padding: 12px 0; }

.rail { display: flex; flex-direction: column; gap: 16px; }
.rail .card { margin: 0; }
.panel { padding: 16px; }
.panel h2 { font-size: 13px; margin: 0 0 10px; }
.panel ul { margin: 0; }
.panel-foot { margin: 10px 0 0; color: var(--muted); }
.panel-foot a { color: var(--ink); }
.big { font-size: 20px; font-weight: 600; color: var(--ink); font-variant-numeric: tabular-nums; }
.issues { list-style: none; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.issues > li > ul { padding-left: 1.2em; }
details.issue summary { cursor: pointer; display: flex; align-items: baseline; gap: 8px; list-style: none; }
details.issue summary::-webkit-details-marker { display: none; }
details.issue summary::before { content: "\\25b8"; color: var(--muted); font-size: 11px; flex: none; }
details.issue[open] summary::before { content: "\\25be"; }
.issue-title { font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
details.issue summary .muted { margin-left: auto; white-space: nowrap; font-size: 12.5px; }
.issue-body { margin: 6px 0 4px 19px; color: var(--muted); font-size: 13px; }
.issue-body p { margin: 0 0 4px; }
.issue-body ul { padding-left: 1.1em; margin: 0; }
.chart { margin: 4px 0 8px; }
.chart-totals { margin: 0 0 8px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; font-size: 13px; }
.chart-totals .key { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
.chart-totals .key.in { background: var(--success); }
.chart-totals .key.out { background: var(--read); margin-left: 8px; }
.chart-totals .muted { margin-left: 4px; }
.stack { display: block; width: 100%; height: 72px; }
.stack rect.in { fill: var(--success); }
.stack rect.out { fill: var(--read); }
.stack rect.zero { fill: var(--bar); }
.chart-axis { display: flex; justify-content: space-between; margin: 4px 0 0; color: var(--muted); font-size: 12px; }
.notifications > summary { cursor: pointer; display: flex; align-items: baseline; gap: 8px; list-style: none; }
.notifications > summary::-webkit-details-marker { display: none; }
.notifications > summary h2 { margin: 0; }
.notifications > summary .muted { margin-left: auto; font-size: 12.5px; }
.notifications > summary::after { content: "\\25be"; color: var(--muted); font-size: 11px; }
.notifications[open] > summary::after { content: "\\25b4"; }
.notifications.has-problems > summary .muted { color: var(--danger); }
.notifications h3 { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 14px 0 6px; }
.notifications ul.notices { padding-left: 1.2em; }
.fix { font-weight: 500; white-space: nowrap; }
.mini { list-style: none; padding: 0; }
.mini li { display: flex; align-items: center; gap: 8px; }
.mini .name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mini .muted { margin-left: auto; white-space: nowrap; font-size: 12.5px; }
.bars { display: block; width: 100%; height: auto; }
.bars rect { fill: var(--ink); }
.bars rect.zero { fill: var(--bar); }
.card-foot { margin: 12px 0 0; }
.footnote { color: var(--muted); font-size: 12.5px; margin: 0; }

.pager { display: flex; align-items: center; gap: 16px; margin: 0 0 16px; }

/* Projects: the filter box and the table with its 14-day charts. */
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 0 0 12px; }
.toolbar input { min-width: 260px; }
.spark-col { width: 120px; }
td.spark-col { vertical-align: middle; }
td.spark-col .bars { width: 98px; }
td.spark-col .bars rect { fill: var(--success); }
td.spark-col .bars rect.zero { fill: var(--bar); }
.state-dot { display: inline-flex; align-items: center; gap: 7px; }

/* A project's page: the state page rendered from its Markdown */
.state { margin: 0 0 12px; }
.state > :first-child { margin-top: 0; }
.state > :last-child, .card > .state:last-child { margin-bottom: 0; }
.state h1, .state h2 { font-size: 15px; margin: 20px 0 8px; }
.state h3, .state h4 { font-size: 14px; }
.lead { font-size: 15px; margin-bottom: 16px; }

/* Search and reading (EXPLORE=on): the box above every page, the results, and a session's messages. */
.searchbar { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 20px; }
.searchbar input[type="search"] { flex: 1 1 240px; min-width: 0; min-height: 40px; }
.searchbar > button { min-height: 40px; }
.search-filters { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 8px; }
.search-filters select { min-height: 32px; }
.search-filters .picker-pop { right: auto; left: 0; }
mark { background: color-mix(in srgb, var(--warn) 24%, transparent); color: inherit; border-radius: 3px; padding: 0 1px; }
.hits { list-style: none; padding: 0; margin: 0; }
.hit { padding: 14px 0; border-bottom: 1px solid var(--hairline); overflow-wrap: anywhere; }
.hit:first-child { padding-top: 0; }
.hit:last-child { padding-bottom: 0; border-bottom: 0; }
.hit + .hit { margin-top: 0; }
.hit-name { font-size: 15px; font-weight: 600; text-decoration: none; }
.hit-name:hover { text-decoration: underline; }
.hit p { margin: 4px 0 0; }
.hit-meta { color: var(--muted); font-size: 12.5px; }
.hits + .card-foot { margin-top: 16px; }
.hits-loose { color: var(--muted); }
.hits + .hits-loose { margin-top: 20px; padding-top: 20px; border-top: 1px solid var(--hairline); }
.prose, .plain, .digest { overflow-wrap: anywhere; }
.prose > :first-child { margin-top: 0; }
.prose > :last-child { margin-bottom: 0; }
.prose h2, .prose h3 { font-size: 15px; margin: 20px 0 8px; }
.prose h4, .prose h5 { font-size: 14px; margin: 16px 0 6px; }
.prose ol { padding-left: 1.6em; margin: 0 0 12px; }
.plain { white-space: pre-wrap; }
.prose pre, .msg pre { font-family: var(--font-mono); font-size: 12.5px; background: var(--chip); border-radius: var(--radius-sm); padding: 10px 12px; margin: 0 0 12px; max-height: 480px; overflow: auto; white-space: pre-wrap; }
.prose pre code { background: none; padding: 0; }
.digest h2 { margin: 20px 0 8px; }
.digest li + li { margin-top: 8px; }
.why { display: block; color: var(--muted); }
.cite { color: var(--muted); font-size: 12.5px; white-space: nowrap; }
.fold { margin-top: 16px; }
.fold summary { cursor: pointer; font-weight: 600; }
.fold ul { margin: 8px 0 0; }
.fold .table-wrap { margin-top: 12px; }
.log { padding-left: 20px; }
.log li { overflow-wrap: anywhere; }
.log li + li { margin-top: 10px; }
.from { display: block; color: var(--muted); font-size: 12.5px; }
.names summary { cursor: pointer; }
.names summary h2 { display: inline; }
.names p { margin: 12px 0; }
.older { list-style: none; padding: 0; margin: 0 0 12px; }
.older li, .merge { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.older li { overflow-wrap: anywhere; }
.older form { margin: 0; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; }
.tags .tag { margin: 0; white-space: normal; overflow-wrap: anywhere; }
a.tag { text-decoration: none; }
a.tag:hover { color: var(--ink); }
.tag-filter { margin: 0; flex-basis: 100%; }
.related { margin-top: 20px; }
.merge input[type="text"] { width: 220px; max-width: 100%; }
.names .merge { margin: 12px 0; }
h1.wrap { overflow-wrap: anywhere; }
.merge { margin: 0; }

/* The home page (EXPLORE=on): a larger search box, then projects beside loose ends. */
.home-search .searchbar { margin: 24px 0; }
.home-search .searchbar input[type="search"], .home-search .searchbar > button { min-height: 52px; font-size: 16px; }
.home { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.home > .card { margin: 0; }
.home-alert { margin: 0 0 16px; }
.home-alert a { color: var(--danger); }
.clamp, .home .loose li { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.loose ul { list-style: none; padding: 0; margin: 4px 0 0; }
.loose li + li { margin-top: 6px; }
.ticks { list-style: none; padding: 0; margin: 0 0 12px; columns: 220px; }
.ticks li { break-inside: avoid; overflow-wrap: anywhere; }
.ticks label { display: block; padding: 4px 0; font-weight: 400; }

/* The home page's graph: names stay readable where the rest is dimmed, since every dot is still a link. */
.home-graph { padding-bottom: 12px; }
.home-graph .button { display: inline-flex; align-items: center; text-decoration: none; }
.home-synced { margin: 0 0 8px; }
.home-synced a { font-weight: 600; }
.home-graph .graph { margin: 12px -20px 0; border-top: 1px solid var(--hairline); border-bottom: 1px solid var(--hairline); }
.home-graph .graph svg { width: 100%; height: clamp(280px, 44vh, 440px); }
.home-graph .live { overflow: hidden; }
.home-graph .live svg { touch-action: pan-y; cursor: grab; user-select: none; -webkit-user-select: none; }
.home-graph .live svg.moving { cursor: grabbing; }
.home-graph .graph svg.picking .node:not(.on) { opacity: 1; }
.home-graph .graph svg.picking .node:not(.on) circle { opacity: 0.4; }
.home-graph .graph svg.picking .node:not(.on) text { fill: var(--muted); }
.home-graph .graph svg.picking .node.on text { fill: var(--ink); font-weight: 600; }
.home-graph .graph svg.picking line:not(.on) { opacity: 0.7; }
.home-graph .graph svg.picking .node.picked circle { stroke: var(--ink); stroke-width: 2.5; }
.graph-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 12px 0 0; }
.graph-foot .dot { vertical-align: -2px; }
.graph-foot .dot.topic { margin-left: 12px; }
html.js .graph-foot .zoom { display: inline-flex; gap: 6px; }
.skip { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.skip:focus { position: static; display: inline-block; width: auto; height: auto; clip: auto; margin: 12px 0 0; }

/* The graph. Without a script it is a plain drawing whose dots are links; the script adds moving,
   zooming and picking on the full map. */
.graph { overflow: auto; }
.graph svg { display: block; max-width: 100%; height: auto; margin: 0 auto; }
.graph .lines line { stroke: var(--bar); stroke-width: 1.2; }
.graph .node { text-decoration: none; outline: none; cursor: pointer; }
.graph .node text { font-size: 12px; text-anchor: middle; fill: var(--ink); paint-order: stroke; stroke: var(--card); stroke-width: 3px; stroke-linejoin: round; }
.graph .project circle, .dot.project { fill: var(--read); background: var(--read); }
.graph .topic circle, .dot.topic { fill: var(--warn); background: var(--warn); }
.graph .topic text { fill: var(--muted); }
.graph .focus text { font-weight: 700; }
.graph .node:focus-visible circle { stroke: var(--ink); stroke-width: 3; }
.graph .node, .graph line { transition: opacity 120ms; }
@media (prefers-reduced-motion: reduce) { .graph .node, .graph line { transition: none; } }
.graph svg.picking .node:not(.on), .graph svg.picking line:not(.on) { opacity: 0.16; }
.graph svg.picking line.on { stroke: var(--muted); stroke-width: 1.8; }
.graph svg.picking .node.picked text { font-weight: 700; }
.map { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 16px; align-items: start; margin-bottom: 16px; }
.map > .graph, .map-side > .card { margin: 0; }
.map > .graph { padding: 0; }
.map .graph svg { width: 100%; min-width: 720px; }
.map .live { overflow: hidden; }
.map .live svg { min-width: 0; height: clamp(320px, 68vh, 760px); touch-action: none; cursor: grab; user-select: none; -webkit-user-select: none; }
.map .live svg.moving { cursor: grabbing; }
.map-side { max-height: clamp(320px, 68vh, 760px); overflow: auto; }
.map-side h2 a { text-decoration: none; }
.map-side h3 { font-size: 13px; margin: 16px 0 6px; }
.map-side .tags { margin: 0 0 12px; }
.graph-key { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; }
.dot { flex: none; width: 12px; height: 12px; border-radius: 50%; }
.dot.topic { width: 8px; height: 8px; margin: 0 2px; }
.graph-tools input { min-width: 220px; }
html.js .graph-tools .zoom { display: inline-flex; gap: 6px; }
.zoom button { min-width: 32px; min-height: 32px; padding: 0 10px; }
.small-graph summary { cursor: pointer; font-weight: 600; }
.small-graph .graph { margin-top: 8px; }
.small-graph .graph svg { max-height: 420px; }
.results { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 16px; align-items: start; }
.results > .card { margin-top: 0; }
.with-graph { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 420px); gap: 24px; align-items: start; }
.msgs { list-style: none; padding: 0; margin: 0; }
.msg { padding: 14px 12px; margin: 0 -12px; border-top: 1px solid var(--hairline); scroll-margin-top: 60px; }
.msgs li + li { margin-top: 0; }
.msg:target { background: var(--chip); border-radius: var(--radius-sm); }
.msg-who { color: var(--muted); font-size: 12.5px; font-weight: 500; margin: 0 0 4px; }
.msg.you .plain { font-weight: 500; }
.msg.tool { padding-top: 6px; padding-bottom: 6px; font-size: 13px; }
.msg.tool summary { cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.msg.tool pre { margin: 8px 0 0; }

/* Access and Computers: active entries first; disconnected ones fold away */
td.actions { text-align: right; white-space: nowrap; }
td.actions form { margin: 0; display: inline-flex; gap: 6px; }
tr.revoked, tr.revoked a { color: var(--muted); }
tr.revoked td.name { font-weight: 400; }
details.revoked-list { margin-top: 12px; }
details.revoked-list summary { color: var(--muted); cursor: pointer; font-size: 13px; font-weight: 500; }
details.revoked-list[open] summary { margin-bottom: 8px; }
.confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; }

/* Sign-in */
.signin { max-width: 360px; margin: 14vh auto 0; padding: 0 16px; }
.signin form { display: flex; flex-direction: column; gap: 10px; }
.signin label { font-weight: 500; }
.signin p { color: var(--muted); margin: 0; }
.signin input[type="text"] { font-family: var(--font-mono); letter-spacing: 0.1em; text-transform: uppercase; min-height: 40px; }
.signin [role="alert"] { color: var(--danger); }
.signin button.primary { background: var(--ink); color: var(--bg); border-color: var(--ink); }
.signin-help { margin-top: 20px; color: var(--muted); }
.signin-help summary { cursor: pointer; color: var(--ink); }
.signin-help ul { padding-left: 18px; margin: 8px 0; }
.signin-help li { margin: 4px 0; }
.connect-claude summary { cursor: pointer; list-style: none; }
.connect-claude summary h2 { display: inline; }
.connect-claude ol { padding-left: 20px; margin: 8px 0; }

/* The sidebar's collapse button, on wide screens with scripting only. Collapsed, the sidebar keeps
   just the icons, as it does on narrower screens. */
.sidebar-toggle { display: none; }
.sidebar-toggle svg { transition: transform 0.15s ease; }
@media (min-width: 1024px) {
  html.js .sidebar-toggle { display: inline-flex; }
  :root[data-sidebar="collapsed"] .sidebar-toggle svg { transform: scaleX(-1); }
  :root[data-sidebar="collapsed"] .shell { grid-template-columns: 64px minmax(0, 1fr); }
  :root[data-sidebar="collapsed"] .sidebar { padding: 16px 10px; align-items: center; }
  :root[data-sidebar="collapsed"] .brand { padding: 0; }
  :root[data-sidebar="collapsed"] .nav a { justify-content: center; padding: 0; width: 40px; height: 40px; }
  :root[data-sidebar="collapsed"] .brand-name,
  :root[data-sidebar="collapsed"] .nav-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  :root[data-sidebar="collapsed"] .sidebar-foot { flex-direction: column; }
  :root[data-sidebar="collapsed"] .sign-out { width: 36px; padding: 0; justify-content: center; }
}

/* Narrow screens: the side panel drops under the feed, problems first. */
@media (max-width: 1023px) {
  .shell { grid-template-columns: 64px minmax(0, 1fr); }
  .sidebar { padding: 16px 10px; align-items: center; }
  .brand { padding: 0; }
  .nav a { justify-content: center; padding: 0; width: 40px; height: 40px; }
  .brand-name, .nav-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .sidebar-foot { flex-direction: column; }
  .sign-out { width: 36px; padding: 0; justify-content: center; }
  .content { padding: 24px; }
  .workbench { grid-template-columns: minmax(0, 1fr); }
  .rail { display: contents; }
  .rail .notifications { order: -1; }
  .workbench > * { margin: 0; }
  .map, .results, .with-graph, .home { grid-template-columns: minmax(0, 1fr); }
  .map-side { max-height: none; }
  .results > aside { order: -1; margin: 0; }
  .workbench { gap: 16px; }
}

/* Phone: the sidebar becomes a slim top bar, the pages a bar of icons along the bottom, and each
   feed line becomes two lines. */
@media (max-width: 767px) {
  .shell { display: block; }
  .sidebar {
    position: sticky;
    z-index: 2;
    height: auto;
    flex-direction: row;
    align-items: center;
    gap: 12px;
    padding: 10px 16px;
    border-right: 0;
    border-bottom: 1px solid var(--hairline);
  }
  .brand-name { position: static; width: auto; height: auto; overflow: visible; clip: auto; }
  .sidebar-foot { flex-direction: row; margin: 0 0 0 auto; }
  .nav {
    position: fixed;
    z-index: 2;
    left: 0;
    right: 0;
    bottom: 0;
    flex-direction: row;
    gap: 0;
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
    background: var(--card);
    border-top: 1px solid var(--hairline);
  }
  .nav a { flex: 1 1 0; flex-direction: column; gap: 2px; width: auto; height: 52px; font-size: 11px; }
  .nav a:hover { background: transparent; }
  .nav a[aria-current="page"] { background: transparent; }
  .nav a[aria-current="page"] svg { color: var(--ink); }
  .nav .nav-label { position: static; width: auto; height: auto; overflow: visible; clip: auto; }
  .content { padding: 16px 16px calc(84px + env(safe-area-inset-bottom)); }
  .feed-card { padding: 12px 14px 4px; }
  .feed-row {
    grid-template-columns: 22px minmax(0, 1fr) auto;
    grid-template-areas: "dir what time" "dir meta meta";
    gap: 2px 10px;
  }
  .feed-dir { grid-area: dir; align-self: start; padding-top: 2px; }
  .feed-what { grid-area: what; }
  .feed-time { grid-area: time; }
  .feed-project { grid-area: meta; font-size: 12.5px; color: var(--muted); }
  .feed-by { display: none; }
  .feed-inner { margin-left: 8px; padding-left: 8px; }
  .project-pick select, .picker-button { max-width: 150px; }
  .picker-pop { right: auto; left: 0; }
  .toolbar input { min-width: 0; width: 100%; }
  /* Tables turn into one block per row, each cell labelled. */
  table.projects thead, table.computers thead { display: none; }
  table.projects tr, table.computers tr { display: grid; grid-template-columns: 1fr auto; gap: 2px 12px; padding: 10px 0; border-bottom: 1px solid var(--hairline); }
  table.projects tbody tr:last-child, table.computers tbody tr:last-child { border-bottom: 0; }
  table.projects td, table.computers td { border: 0; padding: 0; }
  table.projects td.name, table.computers td.name { grid-column: 1 / -1; }
  table.projects td.spark-col { grid-column: 1 / -1; }
  table.projects td[data-label], table.computers td[data-label] { display: flex; gap: 6px; font-size: 13px; color: var(--muted); }
  table.projects td[data-label]::before, table.computers td[data-label]::before { content: attr(data-label) ":"; }
  table.projects td.num { text-align: left; }
  table.computers td.actions { grid-column: 1 / -1; text-align: left; padding-top: 6px; }
  td time .ago { display: inline; }
}
`;

const JS = `(function () {
  'use strict';
  var root = document.documentElement;
  root.classList.add('js');
  try {
    if (localStorage.getItem('hub-sidebar') === 'collapsed') root.setAttribute('data-sidebar', 'collapsed');
  } catch (e) { /* storage blocked: the sidebar stays open */ }

  // Theme: the stored choice wins; without one the page follows prefers-color-scheme through CSS.
  try {
    var saved = localStorage.getItem('hub-theme');
    if (saved === 'light' || saved === 'dark') root.setAttribute('data-theme', saved);
  } catch (e) { /* storage blocked: keep the system default */ }

  function effectiveTheme() {
    var set = root.getAttribute('data-theme');
    if (set === 'light' || set === 'dark') return set;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function timeAgo(then, now) {
    var s = Math.round((now - then) / 1000);
    if (s < 0) s = 0;
    if (s < 45) return 'just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    if (h < 24) return h + ' h ago';
    var d = Math.round(h / 24);
    if (d < 60) return d + ' d ago';
    return Math.round(d / 30) + ' mo ago';
  }

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  function clock(t) { return t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); }
  function day(t, now) {
    var o = { month: 'short', day: 'numeric' };
    if (t.getFullYear() !== now.getFullYear()) o.year = 'numeric';
    return t.toLocaleDateString(undefined, o);
  }
  // Today shows only the clock; an older time shows the day, and the clock too where there is room.
  function short(t, now, withClock) {
    if (sameDay(t, now)) return clock(t);
    return withClock ? day(t, now) + ', ' + clock(t) : day(t, now);
  }

  // data-time picks the form: none (table cells: short time, "x ago" below it),
  // "inline" (short time · x ago), "when" (short time only), "ago" (x ago only),
  // "clock" (the time of day only, under a feed's day heading).
  function localiseTimes() {
    var now = new Date();
    var els = document.querySelectorAll('time[datetime]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var t = new Date(el.getAttribute('datetime'));
      if (isNaN(t.getTime())) continue;
      var mode = el.getAttribute('data-time') || 'stack';
      var ago = timeAgo(t.getTime(), now.getTime());
      el.textContent = '';
      if (mode === 'ago') {
        el.textContent = ago;
      } else if (mode === 'clock') {
        el.textContent = clock(t);
      } else if (mode === 'when') {
        el.textContent = short(t, now, true);
      } else {
        el.appendChild(document.createTextNode(short(t, now, mode === 'inline')));
        var small = document.createElement('span');
        small.className = 'ago';
        small.textContent = ago;
        el.appendChild(small);
      }
      el.setAttribute('title', t.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
    }
  }

  // The server heads each day of a feed in UTC; this redraws the headings in the browser's own days.
  function dayLabel(t, now) {
    var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (sameDay(t, now)) return 'Today';
    if (sameDay(t, yesterday)) return 'Yesterday';
    var o = { weekday: 'short', month: 'short', day: 'numeric' };
    if (t.getFullYear() !== now.getFullYear()) o.year = 'numeric';
    return t.toLocaleDateString(undefined, o);
  }
  function regroupFeeds() {
    var now = new Date();
    var feeds = document.querySelectorAll('[data-feed]');
    for (var i = 0; i < feeds.length; i++) {
      var feed = feeds[i];
      var old = feed.querySelectorAll('.feed-day');
      for (var j = 0; j < old.length; j++) feed.removeChild(old[j]);
      // Only the feed's own lines: a burst's inner lines sit under the burst's heading.
      var rows = [];
      for (var c = 0; c < feed.children.length; c++) {
        var line = feed.children[c];
        if (line.classList.contains('feed-row') || line.classList.contains('feed-burst')) rows.push(line);
      }
      var last = '';
      for (var k = 0; k < rows.length; k++) {
        var tag = rows[k].querySelector('time[datetime]');
        if (!tag) continue;
        var t = new Date(tag.getAttribute('datetime'));
        if (isNaN(t.getTime())) continue;
        var key = t.getFullYear() + '-' + t.getMonth() + '-' + t.getDate();
        if (key === last) continue;
        last = key;
        var head = document.createElement('li');
        head.className = 'feed-day';
        head.textContent = dayLabel(t, now);
        feed.insertBefore(head, rows[k]);
      }
    }
  }

  // Turns a select marked data-picker into a searchable list in the dashboard's own style. The
  // select stays in the form, hidden, so the value still goes with it; scratch projects wait
  // behind their group's heading until it is opened or a search matches them.
  function picker(select) {
    var wrap = document.createElement('div');
    wrap.className = 'picker';
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'picker-button';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    var buttonText = document.createElement('span');
    button.appendChild(buttonText);
    var pop = document.createElement('div');
    pop.className = 'picker-pop';
    pop.hidden = true;
    var search = document.createElement('input');
    search.type = 'search';
    search.className = 'picker-search';
    search.placeholder = 'Find a project';
    search.setAttribute('aria-label', 'Find a project');
    search.autocomplete = 'off';
    var list = document.createElement('ul');
    list.className = 'picker-list';
    list.setAttribute('role', 'listbox');
    list.id = select.id + '-list';
    search.setAttribute('aria-controls', list.id);
    var none = document.createElement('p');
    none.className = 'picker-none';
    none.textContent = 'No project matches.';
    none.hidden = true;
    pop.appendChild(search);
    pop.appendChild(list);
    pop.appendChild(none);
    wrap.appendChild(button);
    wrap.appendChild(pop);
    select.parentNode.insertBefore(wrap, select);
    select.classList.add('picker-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    var items = [];
    var groups = [];
    var active = -1;
    var count = 0;
    function addOption(opt, group) {
      var li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.id = select.id + '-opt-' + (count++);
      li.className = 'picker-option';
      var name = document.createElement('span');
      name.className = 'picker-name';
      var hint = opt.getAttribute('data-hint');
      name.textContent = hint ? opt.textContent.replace(' (' + hint + ')', '') : opt.textContent;
      li.appendChild(name);
      if (hint) {
        var sub = document.createElement('span');
        sub.className = 'picker-hint';
        sub.textContent = hint;
        li.appendChild(sub);
      }
      li.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
      if (opt.selected) buttonText.textContent = opt.textContent;
      var item = { li: li, value: opt.value, text: (opt.textContent + ' ' + opt.value).toLowerCase(), group: group };
      li.addEventListener('mousedown', function (event) { event.preventDefault(); });
      li.addEventListener('click', function () { choose(item); });
      items.push(item);
      list.appendChild(li);
      if (group) group.items.push(item);
    }
    for (var c = 0; c < select.children.length; c++) {
      var child = select.children[c];
      if (child.tagName === 'OPTGROUP') {
        var label = child.getAttribute('label');
        var head = document.createElement('li');
        head.setAttribute('role', 'presentation');
        head.className = 'picker-group';
        var group = { head: head, items: [], folded: label === 'Scratch' && !child.querySelector('option[selected]'), label: label };
        if (group.folded) {
          var more = document.createElement('button');
          more.type = 'button';
          more.className = 'picker-more';
          head.appendChild(more);
          more.addEventListener('mousedown', function (event) { event.preventDefault(); });
          more.addEventListener('click', (function (g) {
            return function () { g.folded = false; filter(); search.focus(); };
          })(group));
          group.more = more;
        } else {
          head.textContent = label;
        }
        list.appendChild(head);
        groups.push(group);
        for (var o = 0; o < child.children.length; o++) addOption(child.children[o], group);
      } else {
        addOption(child, null);
      }
    }

    function visible() {
      return items.filter(function (it) { return !it.li.hidden; });
    }
    function setActive(index) {
      var shown = visible();
      for (var i = 0; i < items.length; i++) items[i].li.classList.remove('active');
      if (shown.length === 0) { active = -1; search.removeAttribute('aria-activedescendant'); return; }
      active = Math.max(0, Math.min(index, shown.length - 1));
      shown[active].li.classList.add('active');
      search.setAttribute('aria-activedescendant', shown[active].li.id);
      shown[active].li.scrollIntoView({ block: 'nearest' });
    }
    function filter() {
      var wanted = search.value.trim().toLowerCase();
      var hits = 0;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var match = wanted === '' || it.text.indexOf(wanted) !== -1;
        var folded = it.group && it.group.folded && wanted === '';
        it.li.hidden = !match || folded;
        if (!it.li.hidden) hits++;
      }
      for (var g = 0; g < groups.length; g++) {
        var gr = groups[g];
        var any = gr.items.some(function (it) { return !it.li.hidden; });
        if (gr.more) {
          gr.more.textContent = gr.label + ' (' + gr.items.length + ')';
          gr.head.hidden = !(gr.folded && wanted === '') && !any;
          gr.more.disabled = !gr.folded || wanted !== '';
        } else {
          gr.head.hidden = !any;
        }
      }
      none.hidden = hits !== 0;
      setActive(0);
    }
    function open() {
      pop.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      wrap.classList.add('open');
      search.value = '';
      filter();
      var shown = visible();
      for (var i = 0; i < shown.length; i++) if (shown[i].li.getAttribute('aria-selected') === 'true') setActive(i);
      search.focus();
    }
    function close(refocus) {
      pop.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      wrap.classList.remove('open');
      if (refocus) button.focus();
    }
    function choose(item) {
      close(true);
      if (item.value === select.value) return;
      select.value = item.value;
      buttonText.textContent = item.li.querySelector('.picker-name').textContent;
      select.form.submit();
    }
    button.addEventListener('click', function () { if (pop.hidden) open(); else close(false); });
    search.addEventListener('input', filter);
    search.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setActive(active + 1); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(active - 1); }
      else if (event.key === 'Enter') { event.preventDefault(); var shown = visible(); if (shown[active]) choose(shown[active]); }
      else if (event.key === 'Escape') { event.preventDefault(); close(true); }
    });
    document.addEventListener('click', function (event) { if (!pop.hidden && !wrap.contains(event.target)) close(false); });
    wrap.addEventListener('focusout', function (event) { if (!pop.hidden && event.relatedTarget && !wrap.contains(event.relatedTarget)) close(false); });
  }

  // A graph: pointing at a dot, or at a result that belongs to one, shows what it links to. On the
  // full map a dot can also be picked and moved, and the drawing dragged and zoomed. On the home
  // page it moves and zooms too, but a dot stays a link, scrolling scrolls the page, and what the
  // server lit stays lit.
  function graph(box) {
    var svg = box.querySelector('svg');
    if (!svg) return;
    var map = box.getAttribute('data-graph') === 'map', home = box.getAttribute('data-graph') === 'home';
    var dots = [].slice.call(svg.querySelectorAll('.node')).map(function (el) {
      var at = el.getAttribute('transform').match(/-?[0-9.]+/g);
      return { el: el, id: el.getAttribute('data-id'), x: +at[0], y: +at[1], lines: [], near: [] };
    });
    [].forEach.call(svg.querySelectorAll('line'), function (el) {
      var a = dots[el.getAttribute('data-a')], b = dots[el.getAttribute('data-b')];
      var line = { el: el, a: a, b: b };
      a.lines.push(line); b.lines.push(line); a.near.push(b); b.near.push(a);
    });
    var picked = home ? dotOf(svg.querySelector('.focus')) : null;
    function byId(id) { return dots.filter(function (d) { return d.id === id; })[0] || null; }
    function dotOf(target) {
      var el = target && target.closest && target.closest('.node');
      return el ? dots.filter(function (d) { return d.el === el; })[0] : null;
    }
    // Lights up these dots with their neighbours, or everything when there are none.
    function light(list) {
      svg.classList.toggle('picking', list.length > 0);
      dots.forEach(function (d) {
        d.el.classList.toggle('on', list.indexOf(d) !== -1 || d.near.some(function (n) { return list.indexOf(n) !== -1; }));
        d.el.classList.toggle('picked', list.indexOf(d) !== -1);
        d.lines.forEach(function (l) { l.el.classList.toggle('on', list.indexOf(l.a) !== -1 || list.indexOf(l.b) !== -1); });
      });
    }
    function rest() { light(picked ? [picked] : []); }
    dots.forEach(function (d) {
      d.el.addEventListener('pointerenter', function (event) { if (event.pointerType !== 'touch') light([d]); });
      d.el.addEventListener('pointerleave', rest);
      d.el.addEventListener('focus', function () { light([d]); });
      d.el.addEventListener('blur', rest);
    });
    if (!map && !home) {
      [].forEach.call(document.querySelectorAll('[data-node]'), function (item) {
        var d = byId(item.getAttribute('data-node'));
        if (!d) return;
        item.addEventListener('pointerenter', function () { light([d]); });
        item.addEventListener('pointerleave', rest);
        item.addEventListener('focusin', function () { light([d]); });
        item.addEventListener('focusout', rest);
      });
      return;
    }

    box.classList.add('live');
    var whole = svg.viewBox.baseVal;
    whole = { x: whole.x, y: whole.y, w: whole.width, h: whole.height };
    var view;
    function size() { var r = svg.getBoundingClientRect(); return { left: r.left, top: r.top, w: r.width || 1, h: r.height || 1 }; }
    function fitScale() { var s = size(); return Math.min(s.w / whole.w, s.h / whole.h); }
    // Pixels per unit, and the point of the drawing in the middle.
    function show(scale, cx, cy) {
      var s = size();
      scale = Math.max(Math.min(fitScale(), 1) * 0.8, Math.min(4, scale));
      cx = Math.max(whole.x, Math.min(whole.x + whole.w, cx));
      cy = Math.max(whole.y, Math.min(whole.y + whole.h, cy));
      view = { scale: scale, cx: cx, cy: cy };
      svg.setAttribute('viewBox', [cx - s.w / scale / 2, cy - s.h / scale / 2, s.w / scale, s.h / scale].join(' '));
    }
    function fit() { show(Math.min(fitScale(), 1.4), whole.x + whole.w / 2, whole.y + whole.h / 2); }
    // Zooms while the point under the pointer stays where it is.
    function zoom(by, px, py) {
      var s = size(), old = view.scale;
      var dx = px - s.left - s.w / 2, dy = py - s.top - s.h / 2;
      var x = view.cx + dx / old, y = view.cy + dy / old;
      show(old * by, x, y);
      show(view.scale, x - dx / view.scale, y - dy / view.scale);
    }
    function pick(d) {
      picked = d;
      rest();
      var panels = document.querySelectorAll('[data-panel]');
      for (var i = 0; i < panels.length; i++) panels[i].hidden = panels[i].getAttribute('data-panel') !== (d ? d.id : '');
    }
    function place(d, x, y) {
      d.x = x; d.y = y;
      d.el.setAttribute('transform', 'translate(' + x + ' ' + y + ')');
      d.lines.forEach(function (l) {
        l.el.setAttribute('x1', l.a.x); l.el.setAttribute('y1', l.a.y);
        l.el.setAttribute('x2', l.b.x); l.el.setAttribute('y2', l.b.y);
      });
    }
    // Names are unreadable with everything in view on a phone, so that starts closer, on the most linked dot.
    // The home page starts on what is lit instead.
    if (fitScale() < 0.7) {
      var hub = picked || dots.reduce(function (a, b) { return b.near.length > a.near.length ? b : a; });
      show(0.85, hub.x, hub.y);
    } else fit();
    // A dot reached with Tab may be out of view.
    dots.forEach(function (d) {
      d.el.addEventListener('focus', function () {
        if (!d.el.matches(':focus-visible')) return;
        var s = size();
        if (Math.abs(d.x - view.cx) * view.scale > s.w / 2 - 20 || Math.abs(d.y - view.cy) * view.scale > s.h / 2 - 20) show(view.scale, d.x, d.y);
      });
    });
    window.addEventListener('resize', function () { show(view.scale, view.cx, view.cy); });

    var down = {}, count = 0, held = null, moved = false, start = null, apart = 0;
    svg.addEventListener('dragstart', function (event) { event.preventDefault(); });
    svg.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (!down[event.pointerId]) count++;
      down[event.pointerId] = { x: event.clientX, y: event.clientY };
      if (count === 1) { moved = false; held = dotOf(event.target); start = { x: event.clientX, y: event.clientY }; }
      else { held = null; moved = true; apart = 0; }
    });
    svg.addEventListener('pointermove', function (event) {
      var was = down[event.pointerId];
      if (!was) return;
      if (!moved && Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) < 6) return;
      if (!moved) { moved = true; svg.classList.add('moving'); }
      try { svg.setPointerCapture(event.pointerId); } catch (e) { /* already lifted */ }
      var dx = event.clientX - was.x, dy = event.clientY - was.y;
      down[event.pointerId] = { x: event.clientX, y: event.clientY };
      if (count > 1) {
        var two = Object.keys(down).slice(0, 2).map(function (k) { return down[k]; });
        var now = Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y);
        show(view.scale, view.cx - dx / 2 / view.scale, view.cy - dy / 2 / view.scale);
        if (apart > 0 && now > 0) zoom(now / apart, (two[0].x + two[1].x) / 2, (two[0].y + two[1].y) / 2);
        apart = now;
      } else if (held) {
        var mx = dx / view.scale, my = dy / view.scale;
        // A dot with no other link goes along; the rest give a little.
        held.near.forEach(function (n) { var give = n.near.length === 1 ? 1 : 0.25; place(n, n.x + mx * give, n.y + my * give); });
        place(held, held.x + mx, held.y + my);
      } else show(view.scale, view.cx - dx / view.scale, view.cy - dy / view.scale);
    });
    function up(event) {
      if (!down[event.pointerId]) return;
      delete down[event.pointerId];
      count--;
      apart = 0;
      if (count === 0) { held = null; svg.classList.remove('moving'); }
    }
    svg.addEventListener('pointerup', up);
    svg.addEventListener('pointercancel', up);
    svg.addEventListener('lostpointercapture', up);
    svg.addEventListener('click', function (event) {
      if (moved && event.detail !== 0) { moved = false; event.preventDefault(); return; }
      if (home || event.ctrlKey || event.metaKey || event.shiftKey) return;
      var d = dotOf(event.target);
      if (d) event.preventDefault();
      pick(d);
    });
    svg.addEventListener('wheel', function (event) {
      if (home && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoom(Math.exp(-Math.max(-60, Math.min(60, event.deltaY * (event.deltaMode ? 20 : 1))) * 0.005), event.clientX, event.clientY);
    }, { passive: false });
    if (map) document.addEventListener('keydown', function (event) { if (event.key === 'Escape') pick(null); });
    [].forEach.call(document.querySelectorAll('[data-zoom]'), function (button) {
      button.addEventListener('click', function () {
        var how = button.getAttribute('data-zoom'), s = size();
        if (how === 'fit') fit();
        else zoom(how === 'in' ? 1.4 : 1 / 1.4, s.left + s.w / 2, s.top + s.h / 2);
      });
    });
    var find = document.getElementById('graph-find');
    if (find) {
      var found = function () {
        var wanted = find.value.trim().toLowerCase();
        return wanted === '' ? [] : dots.filter(function (d) { return d.el.querySelector('title').textContent.replace(/: [^:]*$/, '').toLowerCase().indexOf(wanted) !== -1; });
      };
      find.addEventListener('input', function () {
        var list = found();
        if (list.length > 0) light(list); else rest();
      });
      find.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        var d = found()[0];
        if (d) { pick(d); show(Math.max(view.scale, 1), d.x, d.y); }
      });
    }
    // A link to the map can name a dot after its #.
    var asked = null;
    try { asked = byId(decodeURIComponent(location.hash.slice(1))); } catch (e) { /* not an address of ours */ }
    if (asked) { pick(asked); show(Math.max(view.scale, 1), asked.x, asked.y); }
  }

  function wire() {
    var themeButton = document.querySelector('[data-theme-toggle]');
    if (themeButton) {
      themeButton.addEventListener('click', function () {
        var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
        try { localStorage.setItem('hub-theme', next); } catch (e) { /* not saved */ }
      });
    }
    var sidebarToggle = document.querySelector('[data-sidebar-toggle]');
    if (sidebarToggle) {
      var showSidebar = function () {
        var collapsed = root.getAttribute('data-sidebar') === 'collapsed';
        sidebarToggle.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
        sidebarToggle.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
      };
      showSidebar();
      sidebarToggle.addEventListener('click', function () {
        var collapse = root.getAttribute('data-sidebar') !== 'collapsed';
        if (collapse) root.setAttribute('data-sidebar', 'collapsed');
        else root.removeAttribute('data-sidebar');
        try { localStorage.setItem('hub-sidebar', collapse ? 'collapsed' : 'open'); } catch (e) { /* not saved */ }
        showSidebar();
      });
    }
    // A link to the closed Notifications box opens it.
    var box = document.getElementById('notifications');
    if (box && location.hash === '#notifications') box.open = true;
    // A project picked in a feed's filter applies at once; without scripting its Show button does it.
    var pickers = document.querySelectorAll('select[data-picker]');
    for (var pk = 0; pk < pickers.length; pk++) picker(pickers[pk]);
    var autos = document.querySelectorAll('form[data-autosubmit] select');
    for (var a = 0; a < autos.length; a++) {
      autos[a].addEventListener('change', function (event) { event.currentTarget.form.submit(); });
    }
    // The Projects filter hides the rows whose name, key and summary do not hold the typed text.
    var filters = document.querySelectorAll('input[data-filter-rows]');
    for (var f = 0; f < filters.length; f++) {
      filters[f].addEventListener('input', function (event) {
        var input = event.currentTarget;
        var wanted = input.value.trim().toLowerCase();
        var tables = document.querySelectorAll(input.getAttribute('data-filter-rows'));
        var shown = 0;
        for (var t = 0; t < tables.length; t++) {
          var rows = tables[t].querySelectorAll('tbody tr');
          var before = shown;
          for (var r = 0; r < rows.length; r++) {
            var hit = wanted === '' || (rows[r].getAttribute('data-filter-text') || '').indexOf(wanted) !== -1;
            rows[r].hidden = !hit;
            if (hit) shown++;
          }
          // A folded list opens while it holds a match, and hides while it holds none.
          var fold = tables[t].closest('details');
          if (fold) {
            fold.open = wanted !== '' && shown > before;
            fold.hidden = wanted !== '' && shown === before;
          }
        }
        var none = document.querySelector('.filter-none');
        if (none) none.hidden = shown !== 0;
      });
    }
    var copyButtons = document.querySelectorAll('[data-copy]');
    for (var i = 0; i < copyButtons.length; i++) {
      copyButtons[i].addEventListener('click', function (event) {
        var button = event.currentTarget;
        var text = button.getAttribute('data-copy') || '';
        var done = function () {
          button.textContent = 'Copied';
          setTimeout(function () { button.textContent = 'Copy'; }, 2000);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () {});
      });
    }
    localiseTimes();
    regroupFeeds();
    // The small graph is folded where it would push the results down.
    var folds = document.querySelectorAll('[data-open-wide]');
    for (var g = 0; g < folds.length; g++) folds[g].open = window.innerWidth >= 1024;
    var graphs = document.querySelectorAll('[data-graph]');
    for (var gr = 0; gr < graphs.length; gr++) graph(graphs[gr]);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
`;

const FILES: Record<string, { type: string; body: string | Buffer }> = {
  '/assets/app.css': { type: 'text/css; charset=utf-8', body: CSS },
  '/assets/landing.css': { type: 'text/css; charset=utf-8', body: LANDING_CSS },
  '/assets/app.js': { type: 'text/javascript; charset=utf-8', body: JS },
  // The app icon. Browsers fetch /favicon.ico by habit, so it is served there too (as a PNG,
  // which every browser accepts at that address). The home-screen icon is a full square: phones
  // round the corners themselves.
  '/favicon.svg': { type: 'image/svg+xml', body: ICON_SVG },
  '/favicon.ico': { type: 'image/png', body: iconPng(32) },
  '/apple-touch-icon.png': { type: 'image/png', body: iconPng(180, 0) },
};

export const isAsset = (path: string): boolean => Object.hasOwn(FILES, path);

/**
 * Serves a stylesheet, script or icon. Needs no session, and keeps long-lived caching instead of
 * `no-store`. Icons skip the page CSP: it would forbid the SVG's own style block, and an image
 * runs no script anyway.
 */
export function serveAsset(req: IncomingMessage, res: ServerResponse, path: string): void {
  const file = FILES[path]!;
  const headers = file.type.startsWith('image/')
    ? { 'X-Content-Type-Options': 'nosniff' }
    : securityHeaders();
  res.writeHead(200, {
    ...headers,
    'Cache-Control': 'public, max-age=604800',
    'Content-Type': file.type,
    'Content-Length': Buffer.byteLength(file.body),
  });
  res.end(req.method === 'HEAD' ? undefined : file.body);
}

/**
 * The address a page links an asset by. The query carries a fingerprint of the file, so a deploy
 * that changes it gets a new address and no browser keeps last week's copy from its cache.
 */
const FINGERPRINT: Record<string, string> = Object.fromEntries(
  Object.entries(FILES).map(([path, f]) => [
    path,
    // Letters only: the signed-out page must carry no numbers, so the fingerprint uses a to p.
    [...createHash('sha256').update(f.body).digest().subarray(0, 8)].map((b) => String.fromCharCode(97 + (b % 16))).join(''),
  ]),
);
export const assetHref = (path: '/assets/app.css' | '/assets/app.js' | '/assets/landing.css' | '/favicon.svg'): string => `${path}?v=${FINGERPRINT[path]}`;
