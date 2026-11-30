import React, { useState } from 'react';
import { api } from '../lib/api';
import type { ProviderAuthStatus } from '../lib/types';
import styles from './SettingsModal.module.css';

interface CloudProvidersSectionProps {
  providers: ProviderAuthStatus[];
  onProvidersChanged: (next: ProviderAuthStatus[]) => void;
  onModelsChanged: () => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI',
  google: 'Google (Gemini)',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  groq: 'Groq',
  mistral: 'Mistral',
  xai: 'xAI (Grok)',
};

export const CloudProvidersSection: React.FC<CloudProvidersSectionProps> = ({
  providers,
  onProvidersChanged,
  onModelsChanged,
  onToast,
}) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [keyInput, setKeyInput] = useState('');
  const [customOpen, setCustomOpen] = useState(false);
  const [customId, setCustomId] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const saveKey = async (providerId: string, apiKey: string) => {
    const id = providerId.trim().toLowerCase();
    const key = apiKey.trim();
    if (!id || !key) return;
    setBusyId(id);
    try {
      const res = await api.putAuthProvider(id, key);
      onProvidersChanged(res.providers ?? []);
      onModelsChanged();
      setEditingId(null);
      setKeyInput('');
      setCustomOpen(false);
      setCustomId('');
      setCustomKey('');
      onToast(`API-Key für ${id} gespeichert`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Speichern fehlgeschlagen', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const removeKey = async (providerId: string) => {
    setBusyId(providerId);
    try {
      const res = await api.deleteAuthProvider(providerId);
      onProvidersChanged(res.providers ?? []);
      onModelsChanged();
      if (editingId === providerId) {
        setEditingId(null);
        setKeyInput('');
      }
      onToast(`Gespeicherter Key für ${providerId} entfernt`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Entfernen fehlgeschlagen', 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <div className={styles.sectionHead} style={{ marginBottom: 6 }}>
        <div className={styles.groupTitle} style={{ marginBottom: 0 }}>
          Cloud-Provider &amp; API-Keys (~/.micropi/agent/auth.json)
        </div>
        <button
          type="button"
          className="dsh-chip"
          style={{ height: 22, fontSize: 11 }}
          onClick={() => setCustomOpen((v) => !v)}
        >
          {customOpen ? 'Schließen' : '+ Provider-Key'}
        </button>
      </div>

      <div className={styles.card}>
        {customOpen && (
          <div className={styles.row} style={{ flexWrap: 'wrap', gap: 6 }}>
            <input
              type="text"
              className="dsh-input mono"
              style={{ width: 130 }}
              placeholder="provider-id"
              aria-label="Provider-ID"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
            />
            <input
              type="password"
              className="dsh-input mono"
              style={{ flex: 1, minWidth: 160 }}
              placeholder="API-Key eingeben…"
              aria-label="API-Key"
              value={customKey}
              onChange={(e) => setCustomKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveKey(customId, customKey);
              }}
            />
            <button
              type="button"
              className="dsh-primary-btn"
              disabled={!customId.trim() || !customKey.trim() || busyId !== null}
              onClick={() => void saveKey(customId, customKey)}
            >
              Speichern
            </button>
          </div>
        )}

        {providers.map((p) => {
          const isEditing = editingId === p.provider;
          const isBusy = busyId === p.provider;
          const canDeleteStored = p.source === 'stored';
          const statusLabel = p.configured
            ? p.source === 'stored'
              ? p.envConfigured
                ? 'auth.json + env'
                : p.kind === 'oauth'
                  ? 'OAuth (auth.json)'
                  : 'auth.json'
              : 'Umgebungsvariable'
            : 'nicht konfiguriert';

          return (
            <div key={p.provider} style={{ display: 'flex', flexDirection: 'column' }}>
              <div className={styles.row}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      flex: 'none',
                      background: p.configured ? 'var(--green)' : 'var(--ink-caption)',
                    }}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div className={styles.label}>
                      {PROVIDER_LABELS[p.provider] ?? p.provider}
                    </div>
                    <div className={styles.desc}>{statusLabel}</div>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ height: 22, fontSize: 11 }}
                    disabled={isBusy}
                    onClick={() => {
                      if (isEditing) {
                        setEditingId(null);
                        setKeyInput('');
                      } else {
                        setEditingId(p.provider);
                        setKeyInput('');
                      }
                    }}
                  >
                    {isEditing ? 'Abbrechen' : p.configured ? 'Key ändern' : 'Key setzen'}
                  </button>
                  {canDeleteStored && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                      disabled={isBusy}
                      onClick={() => void removeKey(p.provider)}
                    >
                      Entfernen
                    </button>
                  )}
                </div>
              </div>

              {isEditing && (
                <div
                  className={styles.row}
                  style={{
                    paddingTop: 4,
                    paddingBottom: 10,
                    background: 'var(--bg-layer-2)',
                    gap: 6,
                  }}
                >
                  <input
                    type="password"
                    className="dsh-input mono"
                    style={{ flex: 1 }}
                    autoFocus
                    placeholder={`API-Key für ${p.provider} (wird nie wieder im Klartext angezeigt)…`}
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void saveKey(p.provider, keyInput);
                      else if (e.key === 'Escape') {
                        setEditingId(null);
                        setKeyInput('');
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="dsh-primary-btn"
                    disabled={!keyInput.trim() || isBusy}
                    onClick={() => void saveKey(p.provider, keyInput)}
                  >
                    {isBusy ? '…' : 'Speichern'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
