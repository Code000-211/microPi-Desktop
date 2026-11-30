import type React from 'react';

export function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  fallbackCopy(text);
  return Promise.resolve();
}

function fallbackCopy(text: string): void {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}

/**
 * Shared delegated click handler for rendered markdown containers (ChatView & WorkflowTab):
 * handles code-block copy, code-block soft-wrap toggle, and clickable workspace file links.
 */
export function handleRenderedMarkdownClick(
  e: React.MouseEvent<HTMLElement>,
  onFileClick?: (file: string, line?: string) => void,
): void {
  const origin = e.target as HTMLElement;

  const copyBtn = origin.closest<HTMLButtonElement>('[data-code-copy]');
  if (copyBtn) {
    e.preventDefault();
    const block = copyBtn.closest<HTMLElement>('.upi-code-block');
    const lines = block
      ? Array.from(block.querySelectorAll<HTMLElement>('.upi-code-line')).map(
          (el) => el.textContent ?? '',
        )
      : [];
    const text =
      lines.length > 0 ? lines.join('\n') : block?.querySelector('code')?.textContent ?? '';
    const markCopied = () => {
      copyBtn.dataset.copied = 'true';
      const labelEl = copyBtn.querySelector<HTMLElement>('[data-copy-label]');
      if (labelEl) labelEl.textContent = 'Kopiert';
      const prevTimer = Number(copyBtn.dataset.copyTimer ?? '0');
      if (prevTimer) window.clearTimeout(prevTimer);
      const timer = window.setTimeout(() => {
        delete copyBtn.dataset.copied;
        if (labelEl) labelEl.textContent = 'Kopieren';
      }, 1800);
      copyBtn.dataset.copyTimer = String(timer);
    };
    void copyTextToClipboard(text).then(markCopied);
    return;
  }

  const wrapBtn = origin.closest<HTMLButtonElement>('[data-code-wrap]');
  if (wrapBtn) {
    e.preventDefault();
    const block = wrapBtn.closest<HTMLElement>('.upi-code-block');
    if (block) {
      const next = block.dataset.wrap !== 'true';
      block.dataset.wrap = String(next);
      wrapBtn.dataset.active = String(next);
    }
    return;
  }

  const target = origin.closest<HTMLElement>('[data-file-ref]');
  if (!target || !onFileClick) return;
  e.preventDefault();
  const file = target.dataset.fileRef;
  if (file) {
    onFileClick(file, target.dataset.fileLine || undefined);
  }
}
