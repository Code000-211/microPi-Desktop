import React from 'react';
import type { FileAttachment, ImageAttachment } from '../lib/types';
import { CloseIcon, FileIcon } from './Icons';

interface ImageAttachmentsBarProps {
  attachments: ImageAttachment[];
  onRemove: (id: string) => void;
  files?: FileAttachment[];
  onRemoveFile?: (id: string) => void;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 100 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
}

export const ImageAttachmentsBar: React.FC<ImageAttachmentsBarProps> = ({
  attachments,
  onRemove,
  files = [],
  onRemoveFile,
}) => {
  if (attachments.length === 0 && files.length === 0) return null;
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 6,
        padding: '2px 2px 6px',
      }}
    >
      {attachments.map((img) => (
        <div
          key={img.id}
          style={{
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 6px 3px 3px',
            borderRadius: 9,
            border: '0.5px solid var(--border-l3)',
            background: 'var(--bg-layer-2)',
            maxWidth: 190,
          }}
        >
          <img
            src={img.previewUrl}
            alt={img.name}
            style={{
              width: 30,
              height: 30,
              objectFit: 'cover',
              borderRadius: 6,
              flex: 'none',
            }}
          />
          <span
            className="mono"
            style={{
              fontSize: 11,
              color: 'var(--ink-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={img.name}
          >
            {img.name}
          </span>
          <button
            type="button"
            className="dsh-icon-btn"
            style={{ width: 18, height: 18, borderRadius: 5 }}
            title="Remove image"
            aria-label={`Remove ${img.name}`}
            onClick={() => onRemove(img.id)}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      ))}

      {files.map((f) => (
        <div
          key={f.id}
          style={{
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 6px 4px 8px',
            borderRadius: 9,
            border: '0.5px solid var(--border-l3)',
            background: 'var(--bg-layer-2)',
            maxWidth: 230,
          }}
        >
          <span style={{ color: 'var(--ink-tertiary)', display: 'inline-flex', flex: 'none' }}>
            <FileIcon size={13} />
          </span>
          <span
            className="mono"
            style={{
              fontSize: 11,
              color: 'var(--ink-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={`${f.name} (${formatByteSize(f.size)})`}
          >
            {f.name}
          </span>
          <span
            className="mono"
            style={{ fontSize: 10, color: 'var(--ink-caption)', flex: 'none' }}
          >
            {formatByteSize(f.size)}
          </span>
          {onRemoveFile && (
            <button
              type="button"
              className="dsh-icon-btn"
              style={{ width: 18, height: 18, borderRadius: 5 }}
              title="Remove file"
              aria-label={`Remove ${f.name}`}
              onClick={() => onRemoveFile(f.id)}
            >
              <CloseIcon size={10} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
};
