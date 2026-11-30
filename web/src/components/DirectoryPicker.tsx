import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { FSListResponse } from '../lib/types';
import { FolderIcon } from './Icons';

interface DirectoryPickerProps {
  initialPath?: string;
  busy?: boolean;
  onSelect: (dirPath: string) => void | Promise<void>;
  onClose: () => void;
}

export const DirectoryPicker: React.FC<DirectoryPickerProps> = ({
  initialPath,
  busy,
  onSelect,
  onClose,
}) => {
  const [data, setData] = useState<FSListResponse | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentPathRef = React.useRef<string | undefined>(initialPath);

  const load = useCallback(async (targetPath?: string, hidden = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listDirs(targetPath, hidden);
      currentPathRef.current = res.path;
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verzeichnis konnte nicht gelesen werden');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    currentPathRef.current = initialPath;
  }, [initialPath]);

  useEffect(() => {
    void load(currentPathRef.current, showHidden);
  }, [initialPath, showHidden, load]);

  return (
    <div
      style={{
        borderTop: '0.5px solid var(--border-l1)',
        background: 'var(--bg-layer-2)',
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flex: 1 }}>
          <button
            type="button"
            className="dsh-chip"
            style={{ height: 22, fontSize: 11 }}
            disabled={!data?.parent || loading}
            onClick={() => data?.parent && void load(data.parent, showHidden)}
            title="Übergeordneter Ordner"
          >
            ..
          </button>
          <button
            type="button"
            className="dsh-chip"
            style={{ height: 22, fontSize: 11 }}
            disabled={!data?.home || loading}
            onClick={() => data?.home && void load(data.home, showHidden)}
            title="Home-Ordner"
          >
            ~
          </button>
          <span
            className="mono"
            style={{
              fontSize: 11.5,
              color: 'var(--ink-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={data?.path ?? ''}
          >
            {data?.path ?? 'Lade…'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
          <button
            type="button"
            className="dsh-chip"
            style={{ height: 22, fontSize: 11 }}
            data-on={String(showHidden)}
            onClick={() => setShowHidden((v) => !v)}
            title="Versteckte Ordner anzeigen"
          >
            .*
          </button>
          <button
            type="button"
            className="dsh-chip"
            style={{ height: 22, fontSize: 11 }}
            onClick={onClose}
          >
            Schließen
          </button>
        </div>
      </div>

      {error && (
        <div style={{ fontSize: 11.5, color: 'var(--red)', padding: '2px 4px' }}>{error}</div>
      )}

      <div
        className="dsh-scroll"
        style={{
          maxHeight: 196,
          overflowY: 'auto',
          borderRadius: 8,
          border: '0.5px solid var(--border-l2)',
          background: 'var(--bg-base)',
          padding: 4,
          display: 'flex',
          flexDirection: 'column',
          gap: 1,
        }}
      >
        {loading && !data ? (
          <div style={{ padding: '10px 8px', fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
            Lade Ordner…
          </div>
        ) : (data?.entries.length ?? 0) === 0 ? (
          <div style={{ padding: '10px 8px', fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
            Keine Unterordner.
          </div>
        ) : (
          data?.entries.map((entry) => (
            <div
              key={entry.path}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                borderRadius: 6,
              }}
            >
              <button
                type="button"
                className="dsh-chip"
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 26,
                  justifyContent: 'flex-start',
                  padding: '0 8px',
                  gap: 7,
                }}
                onClick={() => void load(entry.path, showHidden)}
                title={entry.path}
              >
                <FolderIcon size={12.5} />
                <span
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: 'var(--ink-primary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {entry.name}
                </span>
                {entry.isGit && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 10,
                      padding: '0 5px',
                      borderRadius: 4,
                      background: 'var(--accent-soft)',
                      color: 'var(--accent)',
                      flex: 'none',
                    }}
                  >
                    git
                  </span>
                )}
              </button>
              <button
                type="button"
                className="dsh-chip"
                style={{ height: 22, fontSize: 11, color: 'var(--accent)', flex: 'none' }}
                disabled={busy}
                onClick={() => void onSelect(entry.path)}
              >
                Wählen
              </button>
            </div>
          ))
        )}
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button
          type="button"
          className="dsh-primary-btn"
          disabled={!data?.path || busy}
          onClick={() => data?.path && void onSelect(data.path)}
        >
          Aktuellen Ordner hinzufügen
        </button>
      </div>
    </div>
  );
};
