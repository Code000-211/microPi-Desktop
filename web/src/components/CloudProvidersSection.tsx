import React, { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { OAuthFlowSnapshot, ProviderAuthStatus } from '../lib/types';
import styles from './SettingsModal.module.css';

interface CloudProvidersSectionProps {
  providers: ProviderAuthStatus[];
  onProvidersChanged: (next: ProviderAuthStatus[]) => void;
  onModelsChanged: () => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI (ChatGPT)',
  'openai-codex': 'OpenAI Codex (ChatGPT Plus/Pro)',
  'github-copilot': 'GitHub Copilot',
  'google-ai-ultra': 'Google AI Ultra',
  google: 'Google (Gemini)',
  openrouter: 'OpenRouter',
  'kimi-coding': 'Kimi Coding',
  deepseek: 'DeepSeek',
  groq: 'Groq',
  mistral: 'Mistral',
  'ollama-cloud': 'Ollama Cloud',
  xai: 'xAI (Grok)',
  meta: 'Meta',
  radius: 'Radius',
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

  const [oauthFlow, setOAuthFlow] = useState<OAuthFlowSnapshot | null>(null);
  const [oauthInput, setOAuthInput] = useState('');
  const [oauthBusy, setOAuthBusy] = useState(false);
  const activeFlowRef = useRef<string | null>(null);

  useEffect(() => {
    activeFlowRef.current = oauthFlow?.id ?? null;
  }, [oauthFlow?.id]);

  // Cancel any in-flight OAuth flow if the settings modal closes.
  useEffect(() => {
    return () => {
      if (activeFlowRef.current) {
        void api.cancelOAuthFlow(activeFlowRef.current).catch(() => {});
      }
    };
  }, []);

  // Poll active OAuth flow until terminal state.
  useEffect(() => {
    if (!oauthFlow || (oauthFlow.status !== 'running' && oauthFlow.status !== 'waiting_input')) {
      return;
    }
    let stopped = false;
    const flowId = oauthFlow.id;
    const providerId = oauthFlow.provider;
    const poll = async () => {
      try {
        const next = await api.getOAuthFlow(flowId);
        if (stopped) return;
        setOAuthFlow(next);
        if (next.status === 'succeeded') {
          activeFlowRef.current = null;
          const res = await api.getAuthProviders();
          if (!stopped) {
            onProvidersChanged(res.providers ?? []);
            onModelsChanged();
            onToast(`Signed in to ${next.providerName || providerId}`);
            setOAuthFlow(null);
            setOAuthInput('');
          }
        } else if (next.status === 'failed') {
          activeFlowRef.current = null;
          onToast(next.error || `OAuth sign-in failed for ${providerId}`, 'error');
        } else if (next.status === 'cancelled') {
          activeFlowRef.current = null;
          setOAuthFlow(null);
          setOAuthInput('');
        }
      } catch {
        // Keep polling on transient network hiccup until cancelled or timed out.
      }
    };
    const timer = window.setInterval(() => void poll(), 700);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [oauthFlow?.id, oauthFlow?.status, oauthFlow?.provider, onProvidersChanged, onModelsChanged, onToast]);

  const startOAuth = async (providerId: string) => {
    if (oauthFlow && (oauthFlow.status === 'running' || oauthFlow.status === 'waiting_input')) {
      void api.cancelOAuthFlow(oauthFlow.id).catch(() => {});
    }
    setEditingId(null);
    setKeyInput('');
    setOAuthInput('');
    setOAuthBusy(true);
    try {
      const snap = await api.startOAuth(providerId);
      setOAuthFlow(snap);
    } catch (err) {
      onToast(err instanceof Error ? err.message : `Failed to start OAuth for ${providerId}`, 'error');
    } finally {
      setOAuthBusy(false);
    }
  };

  const respondOAuth = async (value: string) => {
    if (!oauthFlow) return;
    setOAuthBusy(true);
    try {
      const next = await api.respondOAuthFlow(oauthFlow.id, value);
      setOAuthFlow(next);
      setOAuthInput('');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to submit OAuth response', 'error');
    } finally {
      setOAuthBusy(false);
    }
  };

  const cancelOAuth = async () => {
    if (!oauthFlow) return;
    const id = oauthFlow.id;
    activeFlowRef.current = null;
    setOAuthFlow(null);
    setOAuthInput('');
    try {
      await api.cancelOAuthFlow(id);
    } catch {
      // Ignore cancel errors.
    }
  };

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
      onToast(`Saved API key for ${id}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Save failed', 'error');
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
      onToast(`Removed stored credentials for ${providerId}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Remove failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <div className={styles.sectionHead} style={{ marginBottom: 6 }}>
        <div className={styles.groupTitle} style={{ marginBottom: 0 }}>
          Cloud Providers &amp; OAuth (~/.micropi/agent/auth.json)
        </div>
        <button
          type="button"
          className="dsh-chip"
          style={{ height: 22, fontSize: 11 }}
          onClick={() => setCustomOpen((v) => !v)}
        >
          {customOpen ? 'Close' : '+ Provider Key'}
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
              aria-label="Provider ID"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
            />
            <input
              type="password"
              className="dsh-input mono"
              style={{ flex: 1, minWidth: 160 }}
              placeholder="Enter API key…"
              aria-label="API Key"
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
              Save
            </button>
          </div>
        )}

        {providers.map((p) => {
          const isEditing = editingId === p.provider;
          const isBusy = busyId === p.provider;
          const isOAuthActive = oauthFlow?.provider === p.provider;
          const canDeleteStored = p.source === 'stored';
          const statusLabel = p.configured
            ? p.source === 'stored'
              ? p.envConfigured
                ? 'auth.json + env'
                : p.kind === 'oauth'
                  ? 'OAuth (auth.json)'
                  : 'auth.json'
              : 'Environment variable'
            : 'not configured';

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
                      {PROVIDER_LABELS[p.provider] ?? p.name ?? p.provider}
                    </div>
                    <div className={styles.desc}>{statusLabel}</div>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  {p.oauthSupported && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{
                        height: 22,
                        fontSize: 11,
                        color: !p.configured ? 'var(--accent)' : undefined,
                      }}
                      disabled={isBusy || oauthBusy}
                      onClick={() => {
                        if (isOAuthActive) {
                          void cancelOAuth();
                        } else {
                          void startOAuth(p.provider);
                        }
                      }}
                    >
                      {isOAuthActive ? 'Cancel' : p.kind === 'oauth' ? 'Re-login' : 'Sign in'}
                    </button>
                  )}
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
                    {isEditing ? 'Cancel' : p.configured ? 'Change key' : 'Set key'}
                  </button>
                  {canDeleteStored && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                      disabled={isBusy}
                      onClick={() => void removeKey(p.provider)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>

              {isOAuthActive && oauthFlow && (
                <div
                  className={styles.row}
                  style={{
                    flexDirection: 'column',
                    alignItems: 'stretch',
                    gap: 8,
                    paddingTop: 8,
                    paddingBottom: 10,
                    background: 'var(--bg-layer-2)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span className={styles.desc} style={{ color: oauthFlow.status === 'failed' ? 'var(--red)' : 'var(--ink-secondary)' }}>
                      {oauthFlow.status === 'failed'
                        ? oauthFlow.error || 'Sign-in failed'
                        : oauthFlow.progress || 'Waiting for OAuth sign-in…'}
                    </span>
                    {oauthFlow.status === 'failed' && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() => setOAuthFlow(null)}
                      >
                        Dismiss
                      </button>
                    )}
                  </div>

                  {oauthFlow.deviceCode && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 10px',
                        borderRadius: 8,
                        border: '0.5px solid var(--border-l2)',
                        background: 'var(--bg-layer-1)',
                      }}
                    >
                      <span className="mono" style={{ fontSize: 13.5, fontWeight: 600, letterSpacing: '0.1em' }}>
                        {oauthFlow.deviceCode}
                      </span>
                      <button
                        type="button"
                        className="dsh-primary-btn"
                        style={{ height: 24, fontSize: 11, padding: '0 10px' }}
                        onClick={() => {
                          if (navigator.clipboard && oauthFlow.deviceCode) {
                            void navigator.clipboard.writeText(oauthFlow.deviceCode).catch(() => {});
                          }
                          const target = oauthFlow.verificationUri || oauthFlow.authUrl;
                          if (target) {
                            window.open(target, '_blank', 'noopener,noreferrer');
                          }
                          onToast('Device code copied');
                        }}
                      >
                        Copy code &amp; open ↗
                      </button>
                    </div>
                  )}

                  {!oauthFlow.deviceCode && oauthFlow.authUrl && (
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <a
                        href={oauthFlow.authUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="dsh-primary-btn"
                        style={{
                          height: 24,
                          fontSize: 11,
                          padding: '0 10px',
                          textDecoration: 'none',
                          display: 'inline-flex',
                          alignItems: 'center',
                        }}
                      >
                        Open sign-in page ↗
                      </a>
                      {oauthFlow.instructions && (
                        <span className={styles.desc}>{oauthFlow.instructions}</span>
                      )}
                    </div>
                  )}

                  {oauthFlow.pendingKind === 'select' && oauthFlow.options && oauthFlow.options.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {oauthFlow.pendingMessage && (
                        <div className={styles.desc}>{oauthFlow.pendingMessage}</div>
                      )}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {oauthFlow.options.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className="dsh-chip"
                            style={{ height: 24, fontSize: 11.5 }}
                            disabled={oauthBusy}
                            onClick={() => void respondOAuth(opt.id)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {(oauthFlow.pendingKind === 'prompt' || oauthFlow.pendingKind === 'manual_code') && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {oauthFlow.pendingMessage && (
                        <div className={styles.desc}>{oauthFlow.pendingMessage}</div>
                      )}
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="text"
                          className="dsh-input mono"
                          style={{ flex: 1 }}
                          autoFocus
                          placeholder={oauthFlow.pendingPlaceholder || 'Enter value…'}
                          value={oauthInput}
                          onChange={(e) => setOAuthInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && (oauthFlow.allowEmpty || oauthInput.trim())) {
                              void respondOAuth(oauthInput.trim());
                            } else if (e.key === 'Escape') {
                              void cancelOAuth();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="dsh-primary-btn"
                          disabled={oauthBusy || (!oauthFlow.allowEmpty && !oauthInput.trim())}
                          onClick={() => void respondOAuth(oauthInput.trim())}
                        >
                          {oauthFlow.allowEmpty && !oauthInput.trim() ? 'Skip' : 'Submit'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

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
                    placeholder={`API key for ${p.provider} (never shown in plaintext again)…`}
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
                    {isBusy ? '…' : 'Save'}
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
