import { describe, expect, it } from 'vitest';
import {
  extractClipboardImages,
  filesToImageAttachments,
  MAX_IMAGE_FILE_BYTES,
} from './images';

describe('images helpers', () => {
  it('converts supported image files to base64 ImageAttachments', async () => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', {
      type: 'image/png',
    });
    const { attachments, errors } = await filesToImageAttachments([file]);
    expect(errors).toEqual([]);
    expect(attachments).toHaveLength(1);
    expect(attachments[0].name).toBe('shot.png');
    expect(attachments[0].mimeType).toBe('image/png');
    expect(attachments[0].data).toBe('iVBORw==');
    expect(attachments[0].previewUrl).toMatch(/^data:image\/png;base64,/);
  });

  it('rejects unsupported MIME types', async () => {
    const svg = new File(['<svg/>'], 'vector.svg', { type: 'image/svg+xml' });
    const { attachments, errors } = await filesToImageAttachments([svg]);
    expect(attachments).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('unsupported format');
  });

  it('rejects files exceeding single-file or total size limits', async () => {
    const big = new File(['x'], 'huge.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    const res1 = await filesToImageAttachments([big]);
    expect(res1.attachments).toEqual([]);
    expect(res1.errors[0]).toContain('10 MB');

    const okFile = new File(['abc'], 'ok.png', { type: 'image/png' });
    const res2 = await filesToImageAttachments([okFile], 14 * 1024 * 1024);
    expect(res2.attachments).toEqual([]);
    expect(res2.errors[0]).toContain('total size');
  });

  it('extracts image files from clipboard DataTransfer items or files fallback', () => {
    const png = new File(['x'], 'clip.png', { type: 'image/png' });
    const txt = new File(['hi'], 'note.txt', { type: 'text/plain' });

    const fromItems = extractClipboardImages({
      items: [
        { kind: 'file', type: 'image/png', getAsFile: () => png },
        { kind: 'file', type: 'text/plain', getAsFile: () => txt },
      ],
      files: [],
    } as unknown as DataTransfer);
    expect(fromItems).toEqual([png]);

    const fromFiles = extractClipboardImages({
      items: [],
      files: [png, txt],
    } as unknown as DataTransfer);
    expect(fromFiles).toEqual([png]);

    expect(extractClipboardImages(null)).toEqual([]);
  });
});
