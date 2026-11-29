import { marked } from 'marked';

const FILE_REF_RE =
  /\b([a-zA-Z0-9_./-]+\.(?:go|ts|tsx|js|jsx|rs|py|c|cc|cpp|h|hpp|md|json|yaml|yml|toml|css|html|sh|sql))(?::(\d+(?:-\d+)?))?\b/g;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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

marked.use({
  renderer,
  gfm: true,
  breaks: true,
});

const MAX_MD_CACHE = 256;
const mdCache = new Map<string, string>();

export function renderMarkdown(source: string): string {
  if (!source) return '';
  const cached = mdCache.get(source);
  if (cached !== undefined) return cached;
  const html = marked.parse(source, { async: false });
  const result = html.replace(
    /(?<![">=/])(\b[a-zA-Z0-9_./-]+\.(?:go|ts|tsx|js|jsx|rs|py|c|cc|cpp|h|hpp|md|json|yaml|yml|toml|css|html|sh|sql)(?::\d+(?:-\d+)?)?\b)(?![^<]*<\/(?:code|a|pre)>)/g,
    (full) => {
      const m = FILE_REF_RE.exec(full);
      FILE_REF_RE.lastIndex = 0;
      if (!m) return full;
      return `<a href="#" class="upi-file-link" data-file-ref="${escapeHtml(m[1])}" data-file-line="${escapeHtml(m[2] ?? '')}">${escapeHtml(full)}</a>`;
    },
  );
  if (mdCache.size >= MAX_MD_CACHE) {
    const oldest = mdCache.keys().next().value;
    if (oldest !== undefined) mdCache.delete(oldest);
  }
  mdCache.set(source, result);
  return result;
}
