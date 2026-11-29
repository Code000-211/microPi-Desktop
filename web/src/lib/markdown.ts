import { marked } from 'marked';
import { escapeHtml, highlightCode, splitHighlightedLines } from './highlight';

const FILE_REF_RE =
  /\b([a-zA-Z0-9_./-]+\.(?:go|ts|tsx|js|jsx|rs|py|c|cc|cpp|h|hpp|md|json|yaml|yml|toml|css|html|sh|sql))(?::(\d+(?:-\d+)?))?\b/g;

// Protected HTML regions where bare filenames must never be rewritten into <a> links.
const PROTECTED_HTML_RE =
  /(<pre\b[\s\S]*?<\/pre>|<code\b[\s\S]*?<\/code>|<a\b[\s\S]*?<\/a>|<[^>]+>)/gi;

const COPY_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

const WRAP_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><line x1="3" y1="18" x2="10" y2="18"/></svg>';

const renderer = new marked.Renderer();

renderer.html = ({ text }) => escapeHtml(text);

renderer.link = ({ href, title, text }) => {
  const safeHref = href && /^(https?:\/\/|mailto:)/i.test(href) ? href : '#';
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${text}</a>`;
};

renderer.codespan = ({ text }) => {
  const trimmed = text.trim();
  const match = /^([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)(?::(\d+(?:-\d+)?))?$/.exec(trimmed);
  if (match && !trimmed.startsWith('http')) {
    const file = escapeHtml(match[1]);
    const line = match[2] ? escapeHtml(match[2]) : '';
    return `<code data-file-ref="${file}" data-file-line="${line}" class="upi-file-link">${escapeHtml(text)}</code>`;
  }
  return `<code>${escapeHtml(text)}</code>`;
};

renderer.code = ({ text, lang }) => {
  const hl = highlightCode(text, lang);
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const highlightedLines = splitHighlightedLines(hl.html);
  const isDiff = hl.hljsLang === 'diff';
  const showLineNumbers = !isDiff && highlightedLines.length >= 3;

  const lineHtml = highlightedLines
    .map((line, idx) => {
      let diffAttr = '';
      if (isDiff) {
        const raw = rawLines[idx] ?? '';
        if (raw.startsWith('@@')) {
          diffAttr = ' data-diff="hunk"';
        } else if (raw.startsWith('+') && !raw.startsWith('+++')) {
          diffAttr = ' data-diff="add"';
        } else if (raw.startsWith('-') && !raw.startsWith('---')) {
          diffAttr = ' data-diff="del"';
        }
      }
      return `<span class="upi-code-line"${diffAttr}>${line}</span>`;
    })
    .join('');

  const langClass = hl.hljsLang ? `hljs language-${escapeHtml(hl.hljsLang)}` : 'hljs';
  const filenameHtml = hl.filename
    ? `<span class="upi-code-sep">·</span><button type="button" class="upi-code-file" data-file-ref="${escapeHtml(hl.filename)}" title="${escapeHtml(hl.filename)} öffnen">${escapeHtml(hl.filename)}</button>`
    : '';
  const lineCountHtml =
    highlightedLines.length >= 8
      ? `<span class="upi-code-count">${highlightedLines.length} Zeilen</span>`
      : '';

  return (
    `<div class="upi-code-block" data-wrap="false" data-line-numbers="${String(showLineNumbers)}">` +
    `<div class="upi-code-head">` +
    `<div class="upi-code-meta">` +
    `<span class="upi-code-lang">${escapeHtml(hl.displayLang)}</span>` +
    filenameHtml +
    lineCountHtml +
    `</div>` +
    `<div class="upi-code-actions">` +
    `<button type="button" class="upi-code-btn" data-code-wrap="true" data-active="false" title="Zeilenumbruch umschalten">${WRAP_ICON_SVG}<span>Wrap</span></button>` +
    `<button type="button" class="upi-code-btn" data-code-copy="true" title="Code kopieren">${COPY_ICON_SVG}<span data-copy-label="true">Kopieren</span></button>` +
    `</div>` +
    `</div>` +
    `<pre class="upi-code-pre dsh-scroll"><code class="${langClass}">${lineHtml}</code></pre>` +
    `</div>`
  );
};

marked.use({
  renderer,
  gfm: true,
  breaks: true,
});

function linkifyFileRefs(html: string): string {
  const parts = html.split(PROTECTED_HTML_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const segment = parts[i];
    if (!segment) continue;
    parts[i] = segment.replace(FILE_REF_RE, (full, file: string, line?: string) => {
      return `<a href="#" class="upi-file-link" data-file-ref="${escapeHtml(file)}" data-file-line="${escapeHtml(line ?? '')}">${escapeHtml(full)}</a>`;
    });
  }
  return parts.join('');
}

const MAX_MD_CACHE = 256;
const mdCache = new Map<string, string>();

export function renderMarkdown(source: string): string {
  if (!source) return '';
  const cached = mdCache.get(source);
  if (cached !== undefined) return cached;
  const html = marked.parse(source, { async: false });
  const result = linkifyFileRefs(html);
  if (mdCache.size >= MAX_MD_CACHE) {
    const oldest = mdCache.keys().next().value;
    if (oldest !== undefined) mdCache.delete(oldest);
  }
  mdCache.set(source, result);
  return result;
}
