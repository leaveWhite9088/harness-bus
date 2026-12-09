export type MarkdownLink =
  | { kind: 'external'; href: string }
  | { kind: 'file'; path: string }
  | { kind: 'anchor'; href: string }
  | { kind: 'blocked' };

const BLOCKED_SCHEME_RE = /^\s*(?:javascript|vbscript|data):/i;
const EXTERNAL_SCHEME_RE = /^(?:https?:\/\/|mailto:)/i;
const FILE_SCHEME_RE = /^file:\/\//i;
const OTHER_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_RE = /^[a-z]:[\\/]/i;

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function normalizeFileHref(raw: string): string {
  const trimmed = raw.trim();
  if (!FILE_SCHEME_RE.test(trimmed)) return safeDecode(trimmed);
  let rest = trimmed.replace(FILE_SCHEME_RE, '');
  if (rest.startsWith('localhost/')) rest = rest.slice('localhost'.length);
  if (/^\/[a-z]:/i.test(rest)) rest = rest.slice(1);
  return safeDecode(rest);
}

/** Custom urlTransform for react-markdown: blocks dangerous schemes while preserving local file refs. */
export function transformMarkdownUrl(url: string): string {
  const trimmed = String(url ?? '').trim();
  if (!trimmed || BLOCKED_SCHEME_RE.test(trimmed)) return '';
  return trimmed;
}

export function classifyMarkdownHref(href?: string | null): MarkdownLink {
  const trimmed = String(href ?? '').trim();
  if (!trimmed || BLOCKED_SCHEME_RE.test(trimmed)) return { kind: 'blocked' };
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return { kind: 'external', href: trimmed };
  if (trimmed.startsWith('#')) return { kind: 'anchor', href: trimmed };
  if (FILE_SCHEME_RE.test(trimmed)) return { kind: 'file', path: normalizeFileHref(trimmed) };
  if (WIN_DRIVE_RE.test(trimmed)) return { kind: 'file', path: safeDecode(trimmed) };
  if (OTHER_SCHEME_RE.test(trimmed)) return { kind: 'blocked' };
  return { kind: 'file', path: safeDecode(trimmed) };
}
