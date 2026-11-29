import React, { useEffect, useState } from 'react';
import type { UIRequest, UIResponse, UISnapshot } from '../lib/types';
import { CloseIcon } from './Icons';
import styles from './Chat.module.css';

interface ExtensionUIDockProps {
  ui?: UISnapshot;
  placement: 'aboveEditor' | 'belowEditor';
  onRespond: (resp: UIResponse) => void;
}

export const ExtensionUIDock: React.FC<ExtensionUIDockProps> = ({ ui, placement, onRespond }) => {
  const [hiddenWidgets, setHiddenWidgets] = useState<Record<string, boolean>>({});
  if (!ui) return null;

  const widgets = Object.values(ui.widgets ?? {}).filter(
    (w) => (w.placement || 'aboveEditor') === placement && !hiddenWidgets[w.key] && w.lines?.length > 0,
  );
  const pending = placement === 'aboveEditor' ? (ui.pending ?? []) : [];

  if (widgets.length === 0 && pending.length === 0) return null;

  return (
    <>
      {widgets.map((w) => (
        <div key={w.key} className={styles.extWidgetStrip}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: 'var(--green)',
                flex: 'none',
              }}
            />
            <span className="mono" style={{ fontWeight: 500, color: 'var(--ink-primary)' }}>
              {w.key}
            </span>
            <span
              style={{
                color: 'var(--ink-tertiary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={w.lines.join('\n')}
            >
              {w.lines.join(' · ')}
            </span>
          </div>
          <button
            type="button"
            style={{
              border: 0,
              background: 'transparent',
              padding: 0,
              cursor: 'pointer',
              color: 'var(--ink-caption)',
              fontSize: 11,
            }}
            onClick={() => setHiddenWidgets((prev) => ({ ...prev, [w.key]: true }))}
          >
            Ausblenden
          </button>
        </div>
      ))}

      {pending.map((req) => (
        <PendingDialogCard key={req.id} req={req} onRespond={onRespond} />
      ))}
    </>
  );
};

const PendingDialogCard: React.FC<{
  req: UIRequest;
  onRespond: (resp: UIResponse) => void;
}> = ({ req, onRespond }) => {
  const [value, setValue] = useState(req.prefill ?? '');
  const [focused, setFocused] = useState(0);
  const [remainingSec, setRemainingSec] = useState<number | null>(
    req.timeoutMs && req.timeoutMs > 0 ? Math.ceil(req.timeoutMs / 1000) : null,
  );

  useEffect(() => {
    if (!req.timeoutMs || req.timeoutMs <= 0) return;
    const end = Date.now() + req.timeoutMs;
    const id = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      setRemainingSec(left);
    }, 500);
    return () => window.clearInterval(id);
  }, [req.id, req.timeoutMs]);

  const cancel = () => onRespond({ id: req.id, cancelled: true });

  return (
    <div className={styles.extCard}>
      <div className={styles.extCardHead}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className={styles.extBadge}>ctx.ui.{req.kind}</span>
          <span style={{ fontSize: 12.5, fontWeight: 500 }}>{req.title}</span>
          {remainingSec !== null && (
            <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
              ({remainingSec} s)
            </span>
          )}
        </div>
        <button type="button" className="dsh-icon-btn" title="Abbrechen (Esc)" onClick={cancel}>
          <CloseIcon size={12} />
        </button>
      </div>

      {req.message && (
        <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', lineHeight: '17px' }}>
          {req.message}
        </div>
      )}

      {req.kind === 'select' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {(req.options ?? []).map((opt, idx) => (
            <button
              key={opt}
              type="button"
              className={styles.extOptionBtn}
              data-focused={String(idx === focused)}
              onMouseEnter={() => setFocused(idx)}
              onClick={() => onRespond({ id: req.id, value: opt })}
            >
              <span className="mono" style={{ color: 'var(--ink-tertiary)', fontSize: 11 }}>
                {idx + 1}
              </span>
              <span>{opt}</span>
            </button>
          ))}
        </div>
      )}

      {req.kind === 'confirm' && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <button
            type="button"
            className="dsh-chip"
            style={{ border: '0.5px solid var(--border-l2)' }}
            onClick={() => onRespond({ id: req.id, confirmed: false })}
          >
            Ablehnen
          </button>
          <button
            type="button"
            className="dsh-primary-btn"
            onClick={() => onRespond({ id: req.id, confirmed: true })}
          >
            Erlauben
          </button>
        </div>
      )}

      {req.kind === 'input' && (
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            className="dsh-input"
            style={{ flex: 1 }}
            value={value}
            placeholder={req.placeholder ?? ''}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onRespond({ id: req.id, value });
              if (e.key === 'Escape') cancel();
            }}
          />
          <button
            type="button"
            className="dsh-primary-btn"
            onClick={() => onRespond({ id: req.id, value })}
          >
            OK
          </button>
        </div>
      )}

      {req.kind === 'editor' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <textarea
            className="dsh-input mono"
            style={{ height: 96, padding: 8, resize: 'vertical' }}
            value={value}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button type="button" className="dsh-chip" onClick={cancel}>
              Abbrechen
            </button>
            <button
              type="button"
              className="dsh-primary-btn"
              onClick={() => onRespond({ id: req.id, value })}
            >
              Übernehmen
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
