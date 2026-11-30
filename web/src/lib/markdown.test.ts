import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';

function renderDom(source: string): HTMLDivElement {
  const root = document.createElement('div');
  root.innerHTML = renderMarkdown(source);
  return root;
}

describe('renderMarkdown', () => {
  describe('empty input and standard Markdown / GFM', () => {
    it('returns empty string for empty input', () => {
      expect(renderMarkdown('')).toBe('');
    });

    it('renders headings, emphasis, lists, blockquotes, GFM tables, and strikethrough', () => {
      const md = [
        '# Title',
        '',
        '**bold** and *italic* and ~~deleted~~',
        '',
        '- item one',
        '- item two',
        '',
        '> quote line',
        '',
        '| Col A | Col B |',
        '| --- | --- |',
        '| 1 | 2 |',
      ].join('\n');

      const root = renderDom(md);
      expect(root.querySelector('h1')?.textContent).toBe('Title');
      expect(root.querySelector('strong')?.textContent).toBe('bold');
      expect(root.querySelector('em')?.textContent).toBe('italic');
      expect(root.querySelector('del')?.textContent).toBe('deleted');
      expect(root.querySelectorAll('li')).toHaveLength(2);
      expect(root.querySelector('blockquote')?.textContent?.trim()).toBe('quote line');
      expect(root.querySelector('table')).not.toBeNull();
      expect(root.querySelectorAll('tbody td')).toHaveLength(2);
    });

    it('converts single newlines inside paragraphs to <br> (breaks: true)', () => {
      const root = renderDom('first line\nsecond line');
      expect(root.querySelector('p br')).not.toBeNull();
    });
  });

  describe('XSS and raw HTML sanitization', () => {
    it('escapes raw <script> tags without creating script elements', () => {
      const root = renderDom('<script>alert("xss")</script>');
      expect(root.querySelector('script')).toBeNull();
      expect(root.textContent).toContain('<script>alert("xss")</script>');
    });

    it('escapes raw <img> tags with event handlers', () => {
      const root = renderDom('<img src="x" onerror="alert(1)">');
      expect(root.querySelector('img')).toBeNull();
      expect(root.textContent).toContain('<img src="x" onerror="alert(1)">');
    });

    it('escapes raw <iframe> tags', () => {
      const root = renderDom('<iframe src="https://evil.test"></iframe>');
      expect(root.querySelector('iframe')).toBeNull();
      expect(root.textContent).toContain('<iframe');
    });

    it('escapes inline raw HTML inside paragraphs', () => {
      const root = renderDom('hello <b onclick="evil()">world</b>');
      expect(root.querySelector('b')).toBeNull();
      expect(root.textContent).toContain('<b onclick="evil()">world</b>');
    });
  });

  describe('safe URL filtering', () => {
    it('allows https, http, mailto, and case-insensitive safe schemes with target and rel', () => {
      const cases = [
        'https://example.com/path',
        'http://127.0.0.1:4177/health',
        'mailto:dev@example.com',
        'HTTPS://EXAMPLE.COM',
      ];
      for (const href of cases) {
        const root = renderDom(`[label](${href})`);
        const anchor = root.querySelector('a');
        expect(anchor).not.toBeNull();
        expect(anchor?.getAttribute('href')).toBe(href);
        expect(anchor?.getAttribute('target')).toBe('_blank');
        expect(anchor?.getAttribute('rel')).toBe('noopener noreferrer');
      }
    });

    it('neutralizes unsafe and relative URLs to href="#"', () => {
      const blocked = [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        './docs/guide.md',
      ];
      for (const href of blocked) {
        const root = renderDom(`[click](${href})`);
        const anchor = root.querySelector('a');
        expect(anchor).not.toBeNull();
        expect(anchor?.getAttribute('href')).toBe('#');
      }
    });

    it('escapes link title attributes and omits title when absent', () => {
      const withTitle = renderDom('[doc](https://example.com "a \\"quote\\" <tag>")');
      const a1 = withTitle.querySelector('a');
      expect(a1).not.toBeNull();
      expect(a1?.getAttribute('title')).toBe('a "quote" <tag>');

      const withoutTitle = renderDom('[doc](https://example.com)');
      const a2 = withoutTitle.querySelector('a');
      expect(a2).not.toBeNull();
      expect(a2?.hasAttribute('title')).toBe(false);
    });
  });

  describe('inline code and file references', () => {
    it('renders bare file paths, file:line, and file:line-range as upi-file-link codespans', () => {
      const r1 = renderDom('`src/App.tsx`');
      const c1 = r1.querySelector('code.upi-file-link');
      expect(c1).not.toBeNull();
      expect(c1?.getAttribute('data-file-ref')).toBe('src/App.tsx');
      expect(c1?.getAttribute('data-file-line')).toBe('');

      const r2 = renderDom('`internal/daemon/server.go:42`');
      const c2 = r2.querySelector('code.upi-file-link');
      expect(c2?.getAttribute('data-file-ref')).toBe('internal/daemon/server.go');
      expect(c2?.getAttribute('data-file-line')).toBe('42');

      const r3 = renderDom('`web/src/lib/markdown.ts:10-25`');
      const c3 = r3.querySelector('code.upi-file-link');
      expect(c3?.getAttribute('data-file-ref')).toBe('web/src/lib/markdown.ts');
      expect(c3?.getAttribute('data-file-line')).toBe('10-25');
    });

    it('keeps non-file inline code and HTTP URLs as plain code elements', () => {
      for (const snippet of ['`const x = 1`', '`https://example.com/app.ts`', '`http://localhost/main.go`']) {
        const root = renderDom(snippet);
        const code = root.querySelector('code');
        expect(code).not.toBeNull();
        expect(code?.classList.contains('upi-file-link')).toBe(false);
        expect(code?.hasAttribute('data-file-ref')).toBe(false);
      }
    });

    it('escapes HTML inside inline code', () => {
      const root = renderDom('`<div class="x">&</div>`');
      const code = root.querySelector('code');
      expect(code).not.toBeNull();
      expect(code?.children).toHaveLength(0);
      expect(code?.textContent).toBe('<div class="x">&</div>');
    });
  });

  describe('fenced code blocks', () => {
    it('renders header, actions, language class, and per-line spans', () => {
      const md = '```ts\nconst a = 1;\nconst b = 2;\n```';
      const root = renderDom(md);

      const block = root.querySelector('.upi-code-block');
      expect(block).not.toBeNull();
      expect(block?.getAttribute('data-wrap')).toBe('false');
      expect(block?.getAttribute('data-line-numbers')).toBe('false');
      expect(root.querySelector('.upi-code-head')).not.toBeNull();
      expect(root.querySelector('.upi-code-lang')?.textContent).toBe('TypeScript');

      const wrapBtn = root.querySelector('button[data-code-wrap="true"]');
      expect(wrapBtn?.getAttribute('data-active')).toBe('false');

      const copyBtn = root.querySelector('button[data-code-copy="true"]');
      expect(copyBtn?.querySelector('[data-copy-label="true"]')?.textContent).toBe('Kopieren');

      const codeEl = root.querySelector('pre.upi-code-pre.dsh-scroll > code');
      expect(codeEl?.className).toBe('hljs language-typescript');
      expect(root.querySelectorAll('.upi-code-line')).toHaveLength(2);
    });

    it('enables line numbers at 3+ lines and shows line count badge at 8+ lines', () => {
      const twoLines = renderDom('```ts\na\nb\n```');
      expect(twoLines.querySelector('.upi-code-block')?.getAttribute('data-line-numbers')).toBe('false');

      const threeLines = renderDom('```ts\na\nb\nc\n```');
      expect(threeLines.querySelector('.upi-code-block')?.getAttribute('data-line-numbers')).toBe('true');

      const sevenLines = renderDom('```ts\n1\n2\n3\n4\n5\n6\n7\n```');
      expect(sevenLines.querySelector('.upi-code-count')).toBeNull();

      const eightLines = renderDom('```ts\n1\n2\n3\n4\n5\n6\n7\n8\n```');
      expect(eightLines.querySelector('.upi-code-count')?.textContent).toBe('8 Zeilen');
    });

    it('renders filename button when fence specifies a filename and omits it otherwise', () => {
      const withFile = renderDom('```ts src/App.tsx\nexport const x = 1;\n```');
      const fileBtn = withFile.querySelector('button.upi-code-file');
      expect(fileBtn).not.toBeNull();
      expect(fileBtn?.getAttribute('data-file-ref')).toBe('src/App.tsx');
      expect(fileBtn?.getAttribute('title')).toBe('src/App.tsx öffnen');
      expect(withFile.querySelector('.upi-code-sep')).not.toBeNull();

      const withoutFile = renderDom('```ts\nexport const x = 1;\n```');
      expect(withoutFile.querySelector('.upi-code-file')).toBeNull();
    });

    it('renders unspecified language fence with hljs class and Code label', () => {
      const root = renderDom('```\nplain block\n```');
      expect(root.querySelector('.upi-code-lang')?.textContent).toBe('Code');
      expect(root.querySelector('pre > code')?.className).toBe('hljs');
    });
  });

  describe('diff code blocks', () => {
    it('disables line numbers and tags hunk, add, and del lines on explicit diff blocks', () => {
      const diffMd = [
        '```diff',
        '--- a/file.go',
        '+++ b/file.go',
        '@@ -1,3 +1,4 @@',
        ' unchanged',
        '-removed',
        '+added',
        '```',
      ].join('\n');

      const root = renderDom(diffMd);
      expect(root.querySelector('.upi-code-block')?.getAttribute('data-line-numbers')).toBe('false');

      const lines = Array.from(root.querySelectorAll('.upi-code-line'));
      expect(lines).toHaveLength(6);
      expect(lines[0].hasAttribute('data-diff')).toBe(false);
      expect(lines[1].hasAttribute('data-diff')).toBe(false);
      expect(lines[2].getAttribute('data-diff')).toBe('hunk');
      expect(lines[3].hasAttribute('data-diff')).toBe(false);
      expect(lines[4].getAttribute('data-diff')).toBe('del');
      expect(lines[5].getAttribute('data-diff')).toBe('add');
    });

    it('auto-detects unified diffs in unfenced-language code blocks', () => {
      const diffMd = [
        '```',
        'diff --git a/x.go b/x.go',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '```',
      ].join('\n');

      const root = renderDom(diffMd);
      expect(root.querySelector('.upi-code-lang')?.textContent).toBe('Diff');
      expect(root.querySelector('.upi-code-block')?.getAttribute('data-line-numbers')).toBe('false');

      const lines = Array.from(root.querySelectorAll('.upi-code-line'));
      expect(lines[1].getAttribute('data-diff')).toBe('hunk');
      expect(lines[2].getAttribute('data-diff')).toBe('del');
      expect(lines[3].getAttribute('data-diff')).toBe('add');
    });
  });

  describe('bare file-reference linkification', () => {
    it('linkifies supported file extensions with optional line and line-range in prose', () => {
      const root = renderDom('Inspect main.go:42 and web/src/App.tsx:10-20 plus config.yaml.');
      const links = Array.from(root.querySelectorAll('a.upi-file-link'));
      expect(links).toHaveLength(3);

      expect(links[0].getAttribute('data-file-ref')).toBe('main.go');
      expect(links[0].getAttribute('data-file-line')).toBe('42');

      expect(links[1].getAttribute('data-file-ref')).toBe('web/src/App.tsx');
      expect(links[1].getAttribute('data-file-line')).toBe('10-20');

      expect(links[2].getAttribute('data-file-ref')).toBe('config.yaml');
      expect(links[2].getAttribute('data-file-line')).toBe('');
    });

    it('does not linkify unsupported extensions in prose', () => {
      const root = renderDom('Download logo.png and bundle.zip.');
      expect(root.querySelectorAll('a.upi-file-link')).toHaveLength(0);
    });

    it('never rewrites filenames inside code blocks, inline code, existing links, or attributes', () => {
      const inFence = renderDom('```txt\nmain.go:10\n```');
      expect(inFence.querySelector('pre a')).toBeNull();

      const inInline = renderDom('`main.go:10`');
      const inlineCode = inInline.querySelector('code.upi-file-link');
      expect(inlineCode).not.toBeNull();
      expect(inlineCode?.querySelector('a')).toBeNull();

      const inLink = renderDom('[see main.go](https://example.com)');
      const anchors = inLink.querySelectorAll('a');
      expect(anchors).toHaveLength(1);
      expect(anchors[0].getAttribute('href')).toBe('https://example.com');

      const inTitle = renderDom('[link](https://example.com "check main.go")');
      const titledAnchor = inTitle.querySelector('a');
      expect(titledAnchor?.getAttribute('title')).toBe('check main.go');
    });
  });

  describe('cache behavior', () => {
    it('returns identical HTML on repeated calls and handles >256 unique inputs cleanly', () => {
      const firstInput = 'Cache sentinel paragraph **unique-0**';
      const initial = renderMarkdown(firstInput);
      expect(renderMarkdown(firstInput)).toBe(initial);

      for (let i = 1; i <= 270; i++) {
        const out = renderMarkdown(`Unique entry number ${i}`);
        expect(out).toContain(`Unique entry number ${i}`);
      }

      expect(renderMarkdown(firstInput)).toBe(initial);
    });
  });
});
