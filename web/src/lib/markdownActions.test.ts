import type React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { handleRenderedMarkdownClick } from './markdownActions';

describe('handleRenderedMarkdownClick', () => {
  it('toggles soft-wrap on code block when wrap button is clicked', () => {
    const container = document.createElement('div');
    container.innerHTML = `
      <div class="upi-code-block" data-wrap="false">
        <button data-code-wrap="true">Wrap</button>
        <pre><code><span class="upi-code-line">hello</span></code></pre>
      </div>
    `;
    const btn = container.querySelector<HTMLButtonElement>('[data-code-wrap]')!;
    const block = container.querySelector<HTMLElement>('.upi-code-block')!;

    handleRenderedMarkdownClick({
      target: btn,
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent<HTMLElement>);

    expect(block.dataset.wrap).toBe('true');
    expect(btn.dataset.active).toBe('true');

    handleRenderedMarkdownClick({
      target: btn,
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent<HTMLElement>);

    expect(block.dataset.wrap).toBe('false');
    expect(btn.dataset.active).toBe('false');
  });

  it('copies joined code lines and marks button as copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const container = document.createElement('div');
    container.innerHTML = `
      <div class="upi-code-block">
        <button data-code-copy="true"><span data-copy-label="true">Kopieren</span></button>
        <pre><code><span class="upi-code-line">const a = 1;</span><span class="upi-code-line">const b = 2;</span></code></pre>
      </div>
    `;
    const label = container.querySelector<HTMLElement>('[data-copy-label]')!;
    const btn = container.querySelector<HTMLButtonElement>('[data-code-copy]')!;

    handleRenderedMarkdownClick({
      target: label,
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent<HTMLElement>);

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('const a = 1;\nconst b = 2;');
      expect(btn.dataset.copied).toBe('true');
      expect(label.textContent).toBe('Kopiert');
    });
  });

  it('invokes onFileClick when clicking a workspace file link', () => {
    const container = document.createElement('div');
    container.innerHTML = `<a data-file-ref="src/App.tsx" data-file-line="42">src/App.tsx:42</a>`;
    const link = container.querySelector<HTMLElement>('[data-file-ref]')!;
    const onFileClick = vi.fn();

    handleRenderedMarkdownClick(
      { target: link, preventDefault: vi.fn() } as unknown as React.MouseEvent<HTMLElement>,
      onFileClick,
    );

    expect(onFileClick).toHaveBeenCalledWith('src/App.tsx', '42');
  });
});
