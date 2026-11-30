import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  highlightCode,
  highlightLineByPath,
  languageForFilePath,
  parseFenceInfo,
  resolveLanguage,
  splitHighlightedLines,
} from './highlight';
import type { FenceInfo, HighlightResult } from './highlight';

describe('escapeHtml', () => {
  it('returns empty string for empty input', () => {
    expect(escapeHtml('')).toBe('');
  });

  it('passes plain ASCII and Unicode text through unchanged', () => {
    expect(escapeHtml('Hello world 123 — Grüße 日本語')).toBe('Hello world 123 — Grüße 日本語');
  });

  it('escapes all five HTML special characters', () => {
    expect(escapeHtml(`& < > " '`)).toBe('&amp; &lt; &gt; &quot; &#39;');
  });

  it('handles repeated adjacent special characters', () => {
    expect(escapeHtml(`&&<<>>""''`)).toBe('&amp;&amp;&lt;&lt;&gt;&gt;&quot;&quot;&#39;&#39;');
  });

  it('double-escapes already-escaped HTML entities', () => {
    expect(escapeHtml('&amp;&lt;')).toBe('&amp;amp;&amp;lt;');
  });
});

describe('resolveLanguage', () => {
  it('returns null for undefined, empty, or whitespace-only inputs', () => {
    expect(resolveLanguage(undefined)).toBeNull();
    expect(resolveLanguage('')).toBeNull();
    expect(resolveLanguage('   \t\n  ')).toBeNull();
  });

  it('trims whitespace and normalizes case', () => {
    expect(resolveLanguage('  Go  ')).toBe('go');
    expect(resolveLanguage('TypeScript')).toBe('typescript');
    expect(resolveLanguage('  RUST ')).toBe('rust');
  });

  it('resolves directly registered languages', () => {
    const direct = [
      'go',
      'typescript',
      'javascript',
      'python',
      'rust',
      'bash',
      'diff',
      'dockerfile',
      'makefile',
      'json',
      'yaml',
      'sql',
      'xml',
      'css',
      'scss',
      'c',
      'cpp',
      'csharp',
      'java',
      'kotlin',
      'php',
      'ruby',
      'swift',
      'graphql',
      'powershell',
      'lua',
      'nix',
      'ini',
      'markdown',
      'plaintext',
    ];
    for (const lang of direct) {
      expect(resolveLanguage(lang)).toBe(lang);
    }
  });

  it('resolves language aliases across shell, JS/TS, systems, and config families', () => {
    const cases: Array<[string, string]> = [
      ['sh', 'bash'],
      ['zsh', 'bash'],
      ['fish', 'bash'],
      ['shell', 'bash'],
      ['console', 'shell'],
      ['terminal', 'shell'],
      ['ts', 'typescript'],
      ['tsx', 'typescript'],
      ['mts', 'typescript'],
      ['cts', 'typescript'],
      ['js', 'javascript'],
      ['jsx', 'javascript'],
      ['mjs', 'javascript'],
      ['cjs', 'javascript'],
      ['golang', 'go'],
      ['py', 'python'],
      ['python3', 'python'],
      ['rs', 'rust'],
      ['yml', 'yaml'],
      ['toml', 'ini'],
      ['conf', 'ini'],
      ['env', 'ini'],
      ['dotenv', 'ini'],
      ['html', 'xml'],
      ['htm', 'xml'],
      ['svg', 'xml'],
      ['svelte', 'xml'],
      ['vue', 'xml'],
      ['cc', 'cpp'],
      ['cxx', 'cpp'],
      ['c++', 'cpp'],
      ['hpp', 'cpp'],
      ['hh', 'cpp'],
      ['hxx', 'cpp'],
      ['h', 'c'],
      ['cs', 'csharp'],
      ['c#', 'csharp'],
      ['kt', 'kotlin'],
      ['kts', 'kotlin'],
      ['rb', 'ruby'],
      ['md', 'markdown'],
      ['mdx', 'markdown'],
      ['docker', 'dockerfile'],
      ['make', 'makefile'],
      ['mk', 'makefile'],
      ['gql', 'graphql'],
      ['ps1', 'powershell'],
      ['pwsh', 'powershell'],
      ['patch', 'diff'],
      ['txt', 'plaintext'],
      ['text', 'plaintext'],
      ['plain', 'plaintext'],
      ['jsonc', 'json'],
      ['json5', 'json'],
    ];
    for (const [alias, expected] of cases) {
      expect(resolveLanguage(alias)).toBe(expected);
    }
  });

  it('returns null for unknown or unregistered languages', () => {
    expect(resolveLanguage('brainfuck')).toBeNull();
    expect(resolveLanguage('unknownlang')).toBeNull();
  });
});

describe('languageForFilePath', () => {
  it('returns null for undefined, null, empty string, or trailing slash directory paths', () => {
    expect(languageForFilePath(undefined)).toBeNull();
    expect(languageForFilePath(null)).toBeNull();
    expect(languageForFilePath('')).toBeNull();
    expect(languageForFilePath('src/')).toBeNull();
  });

  it('recognizes special basenames case-insensitively with or without directories', () => {
    expect(languageForFilePath('Dockerfile')).toBe('dockerfile');
    expect(languageForFilePath('deploy/Dockerfile')).toBe('dockerfile');
    expect(languageForFilePath('Dockerfile.dev')).toBe('dockerfile');
    expect(languageForFilePath('docker/dockerfile.prod')).toBe('dockerfile');
    expect(languageForFilePath('Makefile')).toBe('makefile');
    expect(languageForFilePath('sub/Makefile')).toBe('makefile');
    expect(languageForFilePath('GNUmakefile')).toBe('makefile');
  });

  it('returns null for files without an extension', () => {
    expect(languageForFilePath('README')).toBeNull();
    expect(languageForFilePath('path/to/LICENSE')).toBeNull();
  });

  it('maps standard extensions to highlight.js languages', () => {
    const cases: Array<[string, string]> = [
      ['cmd/main.go', 'go'],
      ['web/src/App.tsx', 'typescript'],
      ['index.mjs', 'javascript'],
      ['script.py', 'python'],
      ['src/lib.rs', 'rust'],
      ['config.yml', 'yaml'],
      ['Cargo.toml', 'ini'],
      ['.env', 'ini'],
      ['index.html', 'xml'],
      ['icon.svg', 'xml'],
      ['header.h', 'c'],
      ['impl.cpp', 'cpp'],
      ['changes.patch', 'diff'],
      ['README.md', 'markdown'],
      ['build.mk', 'makefile'],
      ['flake.nix', 'nix'],
    ];
    for (const [path, expected] of cases) {
      expect(languageForFilePath(path)).toBe(expected);
    }
  });

  it('resolves multi-dot filenames by the last extension', () => {
    expect(languageForFilePath('app.test.ts')).toBe('typescript');
    expect(languageForFilePath('App.module.css')).toBe('css');
  });

  it('returns null for unknown extensions', () => {
    expect(languageForFilePath('archive.tar.gz')).toBeNull();
    expect(languageForFilePath('image.png')).toBeNull();
    expect(languageForFilePath('data.bin')).toBeNull();
  });
});

describe('parseFenceInfo', () => {
  it('returns default Code metadata for undefined, empty, or whitespace-only info', () => {
    const expected: FenceInfo = { rawLang: '', hljsLang: null, displayLang: 'Code' };
    expect(parseFenceInfo(undefined)).toEqual(expected);
    expect(parseFenceInfo('')).toEqual(expected);
    expect(parseFenceInfo('   ')).toEqual(expected);
  });

  it('parses plain language tokens with proper display name precedence', () => {
    expect(parseFenceInfo('go')).toEqual({
      rawLang: 'go',
      hljsLang: 'go',
      displayLang: 'Go',
      filename: undefined,
    });
    expect(parseFenceInfo('TSX')).toEqual({
      rawLang: 'tsx',
      hljsLang: 'typescript',
      displayLang: 'TSX',
      filename: undefined,
    });
    expect(parseFenceInfo('mts')).toEqual({
      rawLang: 'mts',
      hljsLang: 'typescript',
      displayLang: 'TypeScript',
      filename: undefined,
    });
    expect(parseFenceInfo('console')).toEqual({
      rawLang: 'console',
      hljsLang: 'shell',
      displayLang: 'Shell',
      filename: undefined,
    });
  });

  it('extracts space-separated filename and ignores non-filename metadata', () => {
    expect(parseFenceInfo('ts src/App.tsx')).toEqual({
      rawLang: 'ts',
      hljsLang: 'typescript',
      displayLang: 'TypeScript',
      filename: 'src/App.tsx',
    });
    expect(parseFenceInfo('ts highlight-lines')).toEqual({
      rawLang: 'ts',
      hljsLang: 'typescript',
      displayLang: 'TypeScript',
      filename: undefined,
    });
  });

  it('extracts key-value filename metadata with single or double quotes case-insensitively', () => {
    expect(parseFenceInfo('go title="main.go"')).toEqual({
      rawLang: 'go',
      hljsLang: 'go',
      displayLang: 'Go',
      filename: 'main.go',
    });
    expect(parseFenceInfo("py file='scripts/run.py'")).toEqual({
      rawLang: 'py',
      hljsLang: 'python',
      displayLang: 'Python',
      filename: 'scripts/run.py',
    });
    expect(parseFenceInfo('rs FILENAME="src/lib.rs"')).toEqual({
      rawLang: 'rs',
      hljsLang: 'rust',
      displayLang: 'Rust',
      filename: 'src/lib.rs',
    });
  });

  it('parses colon-separated lang:filename and rejects malformed colon forms', () => {
    expect(parseFenceInfo('ts:src/App.tsx')).toEqual({
      rawLang: 'ts',
      hljsLang: 'typescript',
      displayLang: 'TypeScript',
      filename: 'src/App.tsx',
    });
    expect(parseFenceInfo(':foo.ts').filename).toBeUndefined();
    expect(parseFenceInfo('ts:').filename).toBeUndefined();
    expect(parseFenceInfo('ts:foo$bar').filename).toBeUndefined();
  });

  it('falls back to filename-based language inference when lang token is unknown', () => {
    expect(parseFenceInfo('unknown src/main.go')).toEqual({
      rawLang: 'unknown',
      hljsLang: 'go',
      displayLang: 'Go',
      filename: 'src/main.go',
    });
    expect(parseFenceInfo('custom:Dockerfile')).toEqual({
      rawLang: 'custom',
      hljsLang: 'dockerfile',
      displayLang: 'Dockerfile',
      filename: 'Dockerfile',
    });
  });

  it('preserves original casing of unknown language token when no filename is given', () => {
    expect(parseFenceInfo('MyCustomLang')).toEqual({
      rawLang: 'mycustomlang',
      hljsLang: null,
      displayLang: 'MyCustomLang',
      filename: undefined,
    });
  });
});

describe('highlightCode', () => {
  it('highlights known languages with hljs spans', () => {
    const res: HighlightResult = highlightCode('const x: number = 1;', 'ts');
    expect(res.hljsLang).toBe('typescript');
    expect(res.displayLang).toBe('TypeScript');
    expect(res.html).toContain('<span class="hljs-');
  });

  it('escapes HTML and skips highlighting for plaintext variants', () => {
    for (const info of ['text', 'txt', 'plaintext']) {
      const res = highlightCode('<script>alert(1)</script>', info);
      expect(res.hljsLang).toBe('plaintext');
      expect(res.displayLang).toBe('Text');
      expect(res.html).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    }
  });

  it('escapes HTML for missing or unknown non-diff languages', () => {
    const emptyInfo = highlightCode('<div>hello</div>');
    expect(emptyInfo.hljsLang).toBeNull();
    expect(emptyInfo.displayLang).toBe('Code');
    expect(emptyInfo.html).toBe('&lt;div&gt;hello&lt;/div&gt;');

    const unknownInfo = highlightCode('a & b', 'MyLang');
    expect(unknownInfo.hljsLang).toBeNull();
    expect(unknownInfo.displayLang).toBe('MyLang');
    expect(unknownInfo.html).toBe('a &amp; b');
  });

  it('auto-detects unified diffs only when fence info is empty', () => {
    const gitDiff = 'diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+new';
    const resGit = highlightCode(gitDiff);
    expect(resGit.hljsLang).toBe('diff');
    expect(resGit.displayLang).toBe('Diff');
    expect(resGit.html).toContain('hljs-');

    const hunkDiff = '--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,3 @@\n+line';
    const resHunk = highlightCode(hunkDiff);
    expect(resHunk.hljsLang).toBe('diff');
    expect(resHunk.displayLang).toBe('Diff');

    const explicitPlain = highlightCode(gitDiff, 'plaintext');
    expect(explicitPlain.hljsLang).toBe('plaintext');
    expect(explicitPlain.displayLang).toBe('Text');

    const explicitUnknown = highlightCode(gitDiff, 'custom');
    expect(explicitUnknown.hljsLang).toBeNull();
    expect(explicitUnknown.displayLang).toBe('custom');

    const noHunk = highlightCode('--- a/file.txt\n+++ b/file.txt\njust text');
    expect(noHunk.hljsLang).toBeNull();
    expect(noHunk.displayLang).toBe('Code');
  });

  it('preserves filename across highlighted, plaintext, and unknown language paths', () => {
    expect(highlightCode('const a = 1;', 'ts src/a.ts').filename).toBe('src/a.ts');
    expect(highlightCode('hello', 'text title="notes.txt"').filename).toBe('notes.txt');
    expect(highlightCode('hello', 'unknown title="data.bin"').filename).toBe('data.bin');
  });
});

describe('splitHighlightedLines', () => {
  it('handles single line and empty string', () => {
    expect(splitHighlightedLines('hello')).toEqual(['hello']);
    expect(splitHighlightedLines('')).toEqual(['']);
  });

  it('normalizes CRLF and CR line endings to LF', () => {
    expect(splitHighlightedLines('a\r\nb\rc')).toEqual(['a', 'b', 'c']);
  });

  it('strips a single trailing empty line when there are multiple lines', () => {
    expect(splitHighlightedLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitHighlightedLines('\n')).toEqual(['']);
  });

  it('keeps single-line span tags intact', () => {
    const html = '<span class="hljs-keyword">const</span> x = 1;';
    expect(splitHighlightedLines(html)).toEqual([html]);
  });

  it('closes and reopens multi-line span tags across line boundaries', () => {
    const html = '<span class="hljs-comment">/* a\nb\nc */</span>';
    expect(splitHighlightedLines(html)).toEqual([
      '<span class="hljs-comment">/* a</span>',
      '<span class="hljs-comment">b</span>',
      '<span class="hljs-comment">c */</span>',
    ]);
  });

  it('closes and reopens nested multi-line span tags in proper order', () => {
    const html = '<span class="a"><span class="b">one\ntwo</span>\nthree</span>';
    expect(splitHighlightedLines(html)).toEqual([
      '<span class="a"><span class="b">one</span></span>',
      '<span class="a"><span class="b">two</span></span>',
      '<span class="a">three</span>',
    ]);
  });

  it('produces balanced span tags on every line from real highlightCode output', () => {
    const code = '/*\n * block comment\n * line two\n */\nfunc main() {}';
    const highlighted = highlightCode(code, 'go');
    const lines = splitHighlightedLines(highlighted.html);
    expect(lines.length).toBe(5);
    for (const line of lines) {
      const opens = (line.match(/<span\b[^>]*>/g) ?? []).length;
      const closes = (line.match(/<\/span>/g) ?? []).length;
      expect(opens).toBe(closes);
    }
  });
});

describe('highlightLineByPath', () => {
  it('highlights a line when file path maps to a known language', () => {
    const html = highlightLineByPath('main.go', 'func main() {}');
    expect(html).toContain('hljs-');
  });

  it('returns escaped HTML for null, undefined, or unknown extensions', () => {
    expect(highlightLineByPath(null, '<a>&"b"')).toBe('&lt;a&gt;&amp;&quot;b&quot;');
    expect(highlightLineByPath(undefined, '<a>')).toBe('&lt;a&gt;');
    expect(highlightLineByPath('notes.bin', 'x < y & z')).toBe('x &lt; y &amp; z');
  });

  it('returns empty string for empty line', () => {
    expect(highlightLineByPath('main.go', '')).toBe('');
  });
});
