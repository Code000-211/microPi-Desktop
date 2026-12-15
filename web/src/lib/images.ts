import type { FileAttachment, ImageAttachment } from './types';

export const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.svg', '.csv', '.tsv', '.log', '.diff', '.patch', '.env',
  '.go', '.mod', '.sum', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.rs',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.java', '.kt', '.swift', '.cs', '.php', '.lua', '.zig',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.html', '.htm', '.css', '.scss', '.less', '.sql', '.graphql', '.proto', '.tf', '.hcl',
]);

const TEXT_FILENAMES = new Set([
  'dockerfile', 'makefile', 'gemfile', 'rakefile', 'procfile', 'readme', 'license',
  '.gitignore', '.gitattributes', '.editorconfig', '.dockerignore',
]);

export const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 14 * 1024 * 1024;
export const MAX_TEXT_FILE_BYTES = 512 * 1024;
export const MAX_TOTAL_TEXT_BYTES = 2 * 1024 * 1024;

let imgSeq = 0;
let fileSeq = 0;

function readFileAsDataURL(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to read image'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to read file'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

function fileExtension(name: string): string {
  const lower = name.toLowerCase().trim();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot) : '';
}

export function inferImageMime(file: File): string {
  const mime = (file.type || '').toLowerCase().trim();
  if (ALLOWED_IMAGE_MIMES.has(mime)) return mime;
  if (mime === '') {
    const ext = fileExtension(file.name || '');
    if (EXT_TO_IMAGE_MIME[ext]) return EXT_TO_IMAGE_MIME[ext];
  }
  return mime;
}

function isLikelyTextFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase().trim();
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/typescript' ||
    mime === 'application/x-sh' ||
    mime === 'application/x-yaml'
  ) {
    return true;
  }
  const base = (file.name || '').toLowerCase().trim();
  if (TEXT_FILENAMES.has(base)) return true;
  const ext = fileExtension(base);
  return ext !== '' && TEXT_EXTENSIONS.has(ext);
}

export async function filesToImageAttachments(
  files: Iterable<File>,
  existingBytes = 0,
): Promise<{ attachments: ImageAttachment[]; errors: string[] }> {
  const attachments: ImageAttachment[] = [];
  const errors: string[] = [];
  let runningBytes = existingBytes;

  for (const file of files) {
    const mime = inferImageMime(file);
    if (!ALLOWED_IMAGE_MIMES.has(mime)) {
      errors.push(`${file.name || 'File'}: unsupported format (PNG, JPEG, WebP, GIF)`);
      continue;
    }
    if (file.size > MAX_IMAGE_FILE_BYTES) {
      errors.push(`${file.name || 'Image'}: exceeds 10 MB limit`);
      continue;
    }
    if (runningBytes + file.size > MAX_TOTAL_IMAGE_BYTES) {
      errors.push(`${file.name || 'Image'}: total size exceeds limit (14 MB)`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataURL(file);
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx < 0) {
        errors.push(`${file.name || 'Image'}: invalid encoding`);
        continue;
      }
      const base64 = dataUrl.slice(commaIdx + 1).trim();
      if (!base64) {
        errors.push(`${file.name || 'Image'}: empty image data`);
        continue;
      }
      runningBytes += file.size;
      attachments.push({
        id: `img-${Date.now()}-${++imgSeq}`,
        name: file.name || `image.${mime.split('/')[1] || 'png'}`,
        mimeType: mime,
        data: base64,
        previewUrl: dataUrl,
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'Failed to load image');
    }
  }

  return { attachments, errors };
}

export async function filesToMixedAttachments(
  files: Iterable<File>,
  existingImageBytes = 0,
  existingTextBytes = 0,
): Promise<{ images: ImageAttachment[]; files: FileAttachment[]; errors: string[] }> {
  const imageCandidates: File[] = [];
  const textCandidates: File[] = [];
  const errors: string[] = [];

  for (const file of files) {
    const mime = inferImageMime(file);
    if (ALLOWED_IMAGE_MIMES.has(mime)) {
      imageCandidates.push(file);
    } else if (isLikelyTextFile(file)) {
      textCandidates.push(file);
    } else {
      errors.push(`${file.name || 'File'}: unsupported format (drop images or text/code files)`);
    }
  }

  const imgRes =
    imageCandidates.length > 0
      ? await filesToImageAttachments(imageCandidates, existingImageBytes)
      : { attachments: [], errors: [] };
  errors.push(...imgRes.errors);

  const textAttachments: FileAttachment[] = [];
  let runningTextBytes = existingTextBytes;
  for (const file of textCandidates) {
    if (file.size > MAX_TEXT_FILE_BYTES) {
      errors.push(`${file.name || 'File'}: exceeds 512 KB text limit`);
      continue;
    }
    if (runningTextBytes + file.size > MAX_TOTAL_TEXT_BYTES) {
      errors.push(`${file.name || 'File'}: total attached text exceeds 2 MB limit`);
      continue;
    }
    try {
      const text = await readFileAsText(file);
      if (text.includes('\u0000')) {
        errors.push(`${file.name || 'File'}: binary file cannot be attached as text`);
        continue;
      }
      runningTextBytes += file.size;
      textAttachments.push({
        id: `file-${Date.now()}-${++fileSeq}`,
        name: file.name || 'attachment.txt',
        size: file.size,
        content: text,
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'Failed to read file');
    }
  }

  return { images: imgRes.attachments, files: textAttachments, errors };
}

export function formatFileAttachmentsBlock(files: FileAttachment[]): string {
  if (files.length === 0) return '';
  return files
    .map((f) => `<attached_file name="${f.name.replace(/"/g, "'")}">\n${f.content}\n</attached_file>`)
    .join('\n\n');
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
      if (ALLOWED_IMAGE_MIMES.has(inferImageMime(file))) out.push(file);
    }
  }
  return out;
}

export function extractDroppedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  if (data.files && data.files.length > 0) {
    return Array.from(data.files);
  }
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file) out.push(file);
    }
  }
  return out;
}
