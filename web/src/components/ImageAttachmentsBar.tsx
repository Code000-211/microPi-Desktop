import React from 'react';
import type { ImageAttachment } from '../lib/types';
import { CloseIcon } from './Icons';

interface ImageAttachmentsBarProps {
  attachments: ImageAttachment[];
  onRemove: (id: string) => void;
}

export const ImageAttachmentsBar: React.FC<ImageAttachmentsBarProps> = ({
  attachments,
  onRemove,
}) => {
  if (attachments.length === 0) return null;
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
            title="Bild entfernen"
            aria-label={`${img.name} entfernen`}
            onClick={() => onRemove(img.id)}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      ))}
    </div>
  );
};
