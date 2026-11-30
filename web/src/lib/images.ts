import type { ImageAttachment } from './types';

export const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 14 * 1024 * 1024;

let imgSeq = 0;

function readFileAsDataURL(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Bild konnte nicht gelesen werden'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Bild konnte nicht gelesen werden'));
    reader.readAsDataURL(file);
  });
}

export async function filesToImageAttachments(
  files: Iterable<File>,
  existingBytes = 0,
): Promise<{ attachments: ImageAttachment[]; errors: string[] }> {
  const attachments: ImageAttachment[] = [];
  const errors: string[] = [];
  let runningBytes = existingBytes;

  for (const file of files) {
    const mime = (file.type || '').toLowerCase().trim();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) {
      errors.push(`${file.name || 'Datei'}: Format nicht unterstützt (PNG, JPEG, WebP, GIF)`);
      continue;
    }
    if (file.size > MAX_IMAGE_FILE_BYTES) {
      errors.push(`${file.name || 'Bild'}: größer als 10 MB`);
      continue;
    }
    if (runningBytes + file.size > MAX_TOTAL_IMAGE_BYTES) {
      errors.push(`${file.name || 'Bild'}: Gesamtgröße überschreitet Limit (14 MB)`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataURL(file);
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx < 0) {
        errors.push(`${file.name || 'Bild'}: ungültige Kodierung`);
        continue;
      }
      const base64 = dataUrl.slice(commaIdx + 1).trim();
      if (!base64) {
        errors.push(`${file.name || 'Bild'}: leere Bilddaten`);
        continue;
      }
      runningBytes += file.size;
      attachments.push({
        id: `img-${Date.now()}-${++imgSeq}`,
        name: file.name || `bild.${mime.split('/')[1] || 'png'}`,
        mimeType: mime,
        data: base64,
        previewUrl: dataUrl,
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'Bild konnte nicht geladen werden');
    }
  }

  return { attachments, errors };
}

export function extractClipboardImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) out.push(file);
    }
  }
  if (out.length === 0 && data.files?.length) {
    for (const file of Array.from(data.files)) {
      if (file.type.startsWith('image/')) out.push(file);
    }
  }
  return out;
}
