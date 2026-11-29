import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelSummary } from '../lib/types';
import { ChevronDownIcon, PlusIcon } from './Icons';
import styles from './Chat.module.css';

export interface SelectedModelRef {
  provider: string;
  id: string;
  name?: string;
}

interface ModelPickerProps {
  model?: SelectedModelRef | null;
  models: ModelSummary[];
  loading?: boolean;
  disabled?: boolean;
  resetKey?: string;
  onSelect: (provider: string, id: string) => void;
  onReload?: () => void;
  onManageProviders?: () => void;
}

export const ModelPicker: React.FC<ModelPickerProps> = memo(({
  model,
  models,
  loading = false,
  disabled = false,
  resetKey,
  onSelect,
  onReload,
  onManageProviders,
}) => {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [focusIdx, setFocusIdx] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setOpen(false);
    setFilter('');
    setFocusIdx(0);
  }, [resetKey]);

  useEffect(() => {
    if (!open) return;
    if (models.length === 0 && !loading && onReload) {
      onReload();
    }
    const onMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, models.length, loading, onReload]);

  const resolvedLabel = useMemo(() => {
    if (!model) return 'Modell wählen';
    const matched = models.find((m) => m.provider === model.provider && m.id === model.id);
    return matched?.name || model.name || model.id || 'Modell wählen';
  }, [model, models]);

  const filteredModels = useMemo(() => {
    if (!open) return [];
    const tokens = filter
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const list =
      tokens.length > 0
        ? models.filter((m) => {
            const hay = `${m.provider} ${m.id} ${m.name}`.toLowerCase();
            return tokens.every((tok) => hay.includes(tok));
          })
        : models;
    return [...list]
      .sort((a, b) => {
        const availDiff = Number(b.available) - Number(a.available);
        if (availDiff !== 0) return availDiff;
        const provDiff = a.provider.localeCompare(b.provider);
        if (provDiff !== 0) return provDiff;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 80);
  }, [models, filter, open]);

  useEffect(() => {
    setFocusIdx(0);
  }, [filter, open]);

  const pick = (m: ModelSummary) => {
    setOpen(false);
    setFilter('');
    onSelect(m.provider, m.id);
  };

  return (
    <div ref={wrapRef} className={styles.modelPickerWrap}>
      <button
        type="button"
        className={styles.modelChip}
        data-open={String(open)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={model ? `${model.provider}/${model.id}` : 'Modell wählen'}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.modelChipLabel}>{resolvedLabel}</span>
        <ChevronDownIcon size={11} className={styles.modelChipChev} />
      </button>

      {open && (
        <div className={styles.popover} role="listbox" aria-label="Modell wählen">
          <div className={styles.popoverSearch}>
            <input
              ref={inputRef}
              type="text"
              className="dsh-input"
              style={{ width: '100%' }}
              placeholder="Modell oder Provider suchen…"
              value={filter}
              autoFocus
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setFocusIdx((i) => Math.min(i + 1, Math.max(0, filteredModels.length - 1)));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setFocusIdx((i) => Math.max(0, i - 1));
                } else if (e.key === 'Enter' && filteredModels[focusIdx]) {
                  e.preventDefault();
                  pick(filteredModels[focusIdx]);
                }
              }}
            />
          </div>

          <div className={`${styles.popoverList} dsh-scroll`}>
            {loading && models.length === 0 ? (
              <div className={styles.popoverEmpty}>Modelle werden geladen…</div>
            ) : models.length === 0 ? (
              <div className={styles.popoverEmpty}>
                <span>Keine Modelle gefunden.</span>
                {onReload && (
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ marginTop: 6 }}
                    onClick={onReload}
                  >
                    Neu laden
                  </button>
                )}
              </div>
            ) : filteredModels.length === 0 ? (
              <div className={styles.popoverEmpty}>Kein Modell für „{filter}“ gefunden.</div>
            ) : (
              filteredModels.map((m, idx) => {
                const active = model?.provider === m.provider && model?.id === m.id;
                const focused = idx === focusIdx;
                return (
                  <button
                    key={`${m.provider}/${m.id}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={styles.popoverItem}
                    data-active={String(active)}
                    data-focused={String(focused)}
                    title={`${m.provider}/${m.id}`}
                    onMouseEnter={() => setFocusIdx(idx)}
                    onClick={() => pick(m)}
                  >
                    <span className={styles.popoverModelMain}>
                      <span
                        className={styles.popoverDot}
                        style={{ background: m.available ? 'var(--green)' : 'var(--border-l4)' }}
                      />
                      <span className={styles.popoverModelName}>{m.name}</span>
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        flex: 'none',
                        color: m.available ? 'var(--green)' : 'var(--ink-caption)',
                      }}
                    >
                      {m.provider}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {onManageProviders && (
            <div className={styles.popoverFooter}>
              <button
                type="button"
                className={styles.popoverFooterBtn}
                onClick={() => {
                  setOpen(false);
                  onManageProviders();
                }}
              >
                <PlusIcon size={12} />
                <span>Lokalen Provider einbinden…</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
