import { escapeHtml } from './html.js';

/** Attribute-ready addresses. An id or key is one percent-encoded segment, slashes included. */
export const projectHref = (key: string): string => `/projects/${escapeHtml(encodeURIComponent(key))}`;

export const tagHref = (id: number): string => `/tags/${id}`;

/** `seq` opens the conversation at that message. */
export const sessionHref = (sessionId: string, seq: number | null = null): string =>
  `/sessions/${escapeHtml(encodeURIComponent(sessionId))}${seq === null ? '' : `?at=${seq}#m${seq}`}`;

/**
 * What to call a session. Some tools title a session with the first line of its opening message,
 * markup and all, or leave it untitled; its goal says more.
 */
export function sessionName(title: string, goal: string | null): string {
  const weak = /^[#<(]/.test(title) || /^(new session|untitled|test)$/i.test(title);
  return weak && goal !== null && goal !== '' ? goal : title;
}

/** The tools the hub stores sessions from, as people write their names. */
const SOURCES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  note: 'Note',
  doc: 'Document',
};
export const sourceName = (source: string): string => SOURCES[source] ?? source;
