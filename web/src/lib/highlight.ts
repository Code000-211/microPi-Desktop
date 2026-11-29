import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import graphql from 'highlight.js/lib/languages/graphql';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import nix from 'highlight.js/lib/languages/nix';
import php from 'highlight.js/lib/languages/php';
import plaintext from 'highlight.js/lib/languages/plaintext';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('csharp', csharp);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('go', go);
hljs.registerLanguage('graphql', graphql);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('kotlin', kotlin);
hljs.registerLanguage('lua', lua);
hljs.registerLanguage('makefile', makefile);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('nix', nix);
hljs.registerLanguage('php', php);
hljs.registerLanguage('plaintext', plaintext);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('python', python);
hljs.registerLanguage('ruby', ruby);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('scss', scss);
hljs.registerLanguage('shell', shell);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('swift', swift);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

const LANG_ALIASES: Record<string, string> = {
  sh: 'bash',
  zsh: 'bash',
  fish: 'bash',
  shell: 'bash',
  console: 'shell',
  terminal: 'shell',
  golang: 'go',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  python3: 'python',
  rs: 'rust',
  yml: 'yaml',
  toml: 'ini',
  conf: 'ini',
  env: 'ini',
  dotenv: 'ini',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  svelte: 'xml',
  vue: 'xml',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  h: 'c',
  cs: 'csharp',
  'c#': 'csharp',
  kt: 'kotlin',
  kts: 'kotlin',
  rb: 'ruby',
  md: 'markdown',
  mdx: 'markdown',
  docker: 'dockerfile',
  make: 'makefile',
  mk: 'makefile',
  gql: 'graphql',
  ps1: 'powershell',
  pwsh: 'powershell',
  patch: 'diff',
  txt: 'plaintext',
  text: 'plaintext',
  plain: 'plaintext',
  jsonc: 'json',
  json5: 'json',
};

const DISPLAY_NAMES: Record<string, string> = {
  go: 'Go',
  golang: 'Go',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  py: 'Python',
  python: 'Python',
  rs: 'Rust',
  rust: 'Rust',
  sh: 'Bash',
  bash: 'Bash',
  zsh: 'Zsh',
  shell: 'Shell',
  console: 'Shell',
  json: 'JSON',
  jsonc: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  ini: 'INI',
  sql: 'SQL',
  html: 'HTML',
  xml: 'XML',
  svg: 'SVG',
  css: 'CSS',
  scss: 'SCSS',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  cc: 'C++',
  cxx: 'C++',
  hpp: 'C++',
  'c++': 'C++',
  java: 'Java',
  kt: 'Kotlin',
  kotlin: 'Kotlin',
  cs: 'C#',
  csharp: 'C#',
  php: 'PHP',
  rb: 'Ruby',
  ruby: 'Ruby',
  swift: 'Swift',
  diff: 'Diff',
  patch: 'Diff',
  dockerfile: 'Dockerfile',
  docker: 'Dockerfile',
  makefile: 'Makefile',
  make: 'Makefile',
  md: 'Markdown',
  markdown: 'Markdown',
  graphql: 'GraphQL',
  gql: 'GraphQL',
  powershell: 'PowerShell',
  ps1: 'PowerShell',
  lua: 'Lua',
  nix: 'Nix',
  plaintext: 'Text',
  text: 'Text',
  txt: 'Text',
};

const EXT_TO_LANG: Record<string, string> = {
  go: 'go',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  env: 'ini',
  sql: 'sql',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  css: 'css',
  scss: 'scss',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  cs: 'csharp',
  php: 'php',
  rb: 'ruby',
  swift: 'swift',
  diff: 'diff',
  patch: 'diff',
  md: 'markdown',
  markdown: 'markdown',
  graphql: 'graphql',
  gql: 'graphql',
  ps1: 'powershell',
  lua: 'lua',
  nix: 'nix',
  mk: 'makefile',
};

export interface FenceInfo {
  rawLang: string;
  hljsLang: string | null;
  displayLang: string;
  filename?: string;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function resolveLanguage(raw?: string): string | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  const mapped = LANG_ALIASES[clean] ?? clean;
  return hljs.getLanguage(mapped) ? mapped : null;
}

export function languageForFilePath(filePath?: string | null): string | null {
  if (!filePath) return null;
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (!base) return null;
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_LANG[ext] ?? null;
}

export function parseFenceInfo(info?: string): FenceInfo {
  const trimmed = (info ?? '').trim();
  if (!trimmed) {
    return { rawLang: '', hljsLang: null, displayLang: 'Code' };
  }

  let langToken = trimmed;
  let filename: string | undefined;

  // Support forms: `ts src/App.tsx`, `ts:src/App.tsx`, `go title="main.go"`
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx > 0) {
    langToken = trimmed.slice(0, spaceIdx);
    const meta = trimmed.slice(spaceIdx + 1).trim();
    const titleMatch = /(?:title|file|filename)=["']([^"']+)["']/i.exec(meta);
    if (titleMatch) {
      filename = titleMatch[1];
    } else if (/^[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+$/.test(meta)) {
      filename = meta;
    }
  } else if (trimmed.includes(':')) {
    const colonIdx = trimmed.indexOf(':');
    const left = trimmed.slice(0, colonIdx);
    const right = trimmed.slice(colonIdx + 1);
    if (left && right && /^[a-zA-Z0-9_./-]+$/.test(right)) {
      langToken = left;
      filename = right;
    }
  }

  const lower = langToken.toLowerCase();
  let hljsLang = resolveLanguage(lower);
  if (!hljsLang && filename) {
    hljsLang = languageForFilePath(filename);
  }
  const displayLang =
    DISPLAY_NAMES[lower] ??
    (hljsLang ? DISPLAY_NAMES[hljsLang] ?? hljsLang.toUpperCase() : langToken);

  return {
    rawLang: lower,
    hljsLang,
    displayLang,
    filename,
  };
}

function looksLikeUnifiedDiff(code: string): boolean {
  return (
    code.startsWith('diff --git ') ||
    (/^--- .+\n\+\+\+ .+/m.test(code) && /^@@ -\d+/m.test(code))
  );
}

export interface HighlightResult {
  html: string;
  hljsLang: string | null;
  displayLang: string;
  filename?: string;
}

export function highlightCode(code: string, info?: string): HighlightResult {
  const parsed = parseFenceInfo(info);
  let hljsLang = parsed.hljsLang;
  let displayLang = parsed.displayLang;

  if (!hljsLang && !parsed.rawLang && looksLikeUnifiedDiff(code)) {
    hljsLang = 'diff';
    displayLang = 'Diff';
  }

  if (!hljsLang || hljsLang === 'plaintext') {
    return {
      html: escapeHtml(code),
      hljsLang,
      displayLang,
      filename: parsed.filename,
    };
  }

  try {
    const res = hljs.highlight(code, { language: hljsLang, ignoreIllegals: true });
    return {
      html: res.value,
      hljsLang,
      displayLang,
      filename: parsed.filename,
    };
  } catch {
    return {
      html: escapeHtml(code),
      hljsLang: null,
      displayLang,
      filename: parsed.filename,
    };
  }
}

/**
 * Splits highlight.js HTML on newlines while closing and reopening any open
 * `<span ...>` tags across line boundaries so each line is self-contained HTML.
 */
export function splitHighlightedLines(html: string): string[] {
  const normalized = html.replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const out: string[] = [];
  const openStack: string[] = [];
  const tagRe = /<\/?span\b[^>]*>/g;

  for (const rawLine of rawLines) {
    let prefix = '';
    for (const openTag of openStack) prefix += openTag;

    tagRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(rawLine)) !== null) {
      const tag = m[0];
      if (tag.startsWith('</')) {
        openStack.pop();
      } else {
        openStack.push(tag);
      }
    }

    let suffix = '';
    for (let i = 0; i < openStack.length; i++) suffix += '</span>';
    out.push(prefix + rawLine + suffix);
  }

  return out;
}

/** Highlights a single line of code according to a workspace file path (used by Diff view). */
export function highlightLineByPath(filePath: string | null | undefined, line: string): string {
  const lang = languageForFilePath(filePath);
  if (!lang || !line) return escapeHtml(line);
  try {
    return hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(line);
  }
}
