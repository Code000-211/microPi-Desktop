import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type {
  CustomModelConfig,
  CustomProviderSummary,
  DiscoveredLocalServer,
} from '../lib/types';
import { CloseIcon, PlusIcon } from './Icons';
import styles from './SettingsModal.module.css';

interface ProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  api: string;
}

const PRESETS: ProviderPreset[] = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
  { id: 'lm-studio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions' },
  { id: 'llama-cpp', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions' },
  { id: 'llama-router', label: 'llama.cpp Router', baseUrl: 'http://127.0.0.1:9931/v1', api: 'openai-completions' },
  { id: 'vllm', label: 'vLLM / SGLang', baseUrl: 'http://127.0.0.1:8000/v1', api: 'openai-completions' },
  { id: 'local', label: 'Benutzerdefiniert', baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions' },
];

interface EditableModel extends CustomModelConfig {
  selected: boolean;
}

interface LocalProvidersSectionProps {
  hasDefaultModel: boolean;
  onSetDefaultModel: (provider: string, modelId: string) => Promise<void>;
  onModelsChanged: () => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
}

export const LocalProvidersSection: React.FC<LocalProvidersSectionProps> = ({
  hasDefaultModel,
  onSetDefaultModel,
  onModelsChanged,
  onToast,
}) => {
  const [customProviders, setCustomProviders] = useState<CustomProviderSummary[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredLocalServer[]>([]);
  const [scanning, setScanning] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);

  // Add / edit form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingExisting, setEditingExisting] = useState(false);
  const [providerId, setProviderId] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiType, setApiType] = useState('openai-completions');
  const [apiKey, setApiKey] = useState('');
  const [existingKeyHint, setExistingKeyHint] = useState('');
  const [formModels, setFormModels] = useState<EditableModel[]>([]);
  const [manualModelId, setManualModelId] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeMsg, setProbeMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const res = await api.listCustomProviders();
      setCustomProviders(res.providers ?? []);
    } catch {
      // Ignore transient errors
    }
  }, []);

  const runDiscovery = useCallback(async () => {
    setScanning(true);
    try {
      const res = await api.discoverLocalProviders();
      setDiscovered(res.servers ?? []);
    } catch {
      setDiscovered([]);
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    void runDiscovery();
  }, [loadAll, runDiscovery]);

  const probeIntoForm = useCallback(
    async (targetUrl: string, targetApi: string, targetKey: string) => {
      const trimmed = targetUrl.trim();
      if (!trimmed) return;
      setProbing(true);
      setProbeMsg(null);
      try {
        const res = await api.probeProvider({
          baseUrl: trimmed,
          api: targetApi,
          apiKey: targetKey.trim() || undefined,
        });
        if (!res.reachable) {
          setProbeMsg({
            ok: false,
            text: `${res.error || 'Server nicht erreichbar'} — Modelle können auch manuell eingetragen werden.`,
          });
          return;
        }
        if (res.normalizedBaseUrl) {
          setBaseUrl(res.normalizedBaseUrl);
        }
        const found = res.models ?? [];
        setFormModels((prev) => {
          const prevById = new Map(prev.map((m) => [m.id, m]));
          const merged: EditableModel[] = found.map((m) => {
            const old = prevById.get(m.id);
            return old ? { ...old, selected: true } : { ...m, selected: true };
          });
          for (const old of prev) {
            if (!found.some((m) => m.id === old.id)) {
              merged.push(old);
            }
          }
          return merged;
        });
        setProbeMsg({
          ok: true,
          text:
            found.length > 0
              ? `Verbunden · ${found.length} ${found.length === 1 ? 'Modell' : 'Modelle'} erkannt`
              : 'Verbunden · Server meldet aktuell keine geladenen Modelle (manuelle Eingabe möglich).',
        });
      } catch (err) {
        setProbeMsg({
          ok: false,
          text: err instanceof Error ? err.message : 'Verbindungstest fehlgeschlagen',
        });
      } finally {
        setProbing(false);
      }
    },
    [],
  );

  const openPreset = (preset: ProviderPreset) => {
    const existing = customProviders.find((p) => p.id === preset.id);
    setFormOpen(true);
    setEditingExisting(Boolean(existing));
    setProviderId(preset.id);
    setBaseUrl(existing?.baseUrl || preset.baseUrl);
    setApiType(existing?.api || preset.api);
    setApiKey('');
    setExistingKeyHint(existing?.apiKeyHint || '');
    setFormModels((existing?.models ?? []).map((m) => ({ ...m, selected: true })));
    setManualModelId('');
    setSetAsDefault(!hasDefaultModel);
    setProbeMsg(null);
    if (preset.id !== 'local') {
      void probeIntoForm(existing?.baseUrl || preset.baseUrl, existing?.api || preset.api, '');
    }
  };

  const openEdit = (p: CustomProviderSummary) => {
    setFormOpen(true);
    setEditingExisting(true);
    setProviderId(p.id);
    setBaseUrl(p.baseUrl);
    setApiType(p.api || 'openai-completions');
    setApiKey('');
    setExistingKeyHint(p.apiKeyHint || '');
    setFormModels(p.models.map((m) => ({ ...m, selected: true })));
    setManualModelId('');
    setSetAsDefault(false);
    setProbeMsg(null);
  };

  const openDiscoveredForEdit = (srv: DiscoveredLocalServer) => {
    setFormOpen(true);
    setEditingExisting(srv.alreadyConfigured);
    setProviderId(srv.presetId);
    setBaseUrl(srv.baseUrl);
    setApiType(srv.api || 'openai-completions');
    setApiKey('');
    setExistingKeyHint('');
    setFormModels(srv.models.map((m) => ({ ...m, selected: true })));
    setManualModelId('');
    setSetAsDefault(!hasDefaultModel);
    setProbeMsg({
      ok: true,
      text: `Verbunden · ${srv.models.length} ${srv.models.length === 1 ? 'Modell' : 'Modelle'} erkannt`,
    });
  };

  const quickConnectDiscovered = async (srv: DiscoveredLocalServer) => {
    if (srv.models.length === 0) {
      openDiscoveredForEdit(srv);
      return;
    }
    setSyncingId(srv.presetId);
    try {
      const res = await api.saveCustomProvider(srv.presetId, {
        baseUrl: srv.baseUrl,
        api: srv.api,
        models: srv.models,
      });
      setCustomProviders(res.providers ?? []);
      if (!hasDefaultModel && srv.models[0]) {
        await onSetDefaultModel(srv.presetId, srv.models[0].id);
      }
      onModelsChanged();
      void runDiscovery();
      onToast(`${srv.label} eingebunden (${srv.models.length} Modelle)`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Einbinden fehlgeschlagen', 'error');
    } finally {
      setSyncingId(null);
    }
  };

  const syncExistingProvider = async (p: CustomProviderSummary) => {
    setSyncingId(p.id);
    try {
      const probe = await api.probeProvider({ baseUrl: p.baseUrl, api: p.api });
      if (!probe.reachable) {
        onToast(probe.error || `${p.id} nicht erreichbar`, 'warning');
        return;
      }
      if (probe.models.length === 0) {
        onToast(`${p.id} erreichbar, aber keine Modelle gemeldet`, 'warning');
        return;
      }
      const existingById = new Map(p.models.map((m) => [m.id, m]));
      const merged = probe.models.map((m) => {
        const old = existingById.get(m.id);
        return old ? { ...m, reasoning: old.reasoning, contextWindow: old.contextWindow, maxTokens: old.maxTokens } : m;
      });
      const res = await api.saveCustomProvider(p.id, {
        baseUrl: probe.normalizedBaseUrl || p.baseUrl,
        api: p.api,
        models: merged,
      });
      setCustomProviders(res.providers ?? []);
      onModelsChanged();
      onToast(`${p.id}: ${merged.length} Modelle aktualisiert`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Sync fehlgeschlagen', 'error');
    } finally {
      setSyncingId(null);
    }
  };

  const removeProvider = async (id: string) => {
    try {
      const res = await api.deleteCustomProvider(id);
      setCustomProviders(res.providers ?? []);
      if (formOpen && providerId === id) {
        setFormOpen(false);
      }
      onModelsChanged();
      void runDiscovery();
      onToast(`Provider „${id}“ entfernt`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Entfernen fehlgeschlagen', 'error');
    }
  };

  const addManualModel = () => {
    const id = manualModelId.trim();
    if (!id) return;
    setFormModels((prev) => {
      if (prev.some((m) => m.id === id)) return prev;
      const lower = id.toLowerCase();
      const reasoning =
        lower.includes('r1') ||
        lower.includes('qwq') ||
        lower.includes('qwen3') ||
        lower.includes('thinking') ||
        lower.includes('reasoner');
      return [
        ...prev,
        {
          id,
          name: id,
          reasoning,
          contextWindow: 32768,
          maxTokens: 8192,
          selected: true,
        },
      ];
    });
    setManualModelId('');
  };

  const saveForm = async () => {
    const id = providerId.trim();
    const url = baseUrl.trim();
    const chosen = formModels
      .filter((m) => m.selected)
      .map(({ id: mid, name, reasoning, contextWindow, maxTokens }) => ({
        id: mid,
        name: name || mid,
        reasoning,
        contextWindow: contextWindow > 0 ? contextWindow : 32768,
        maxTokens: maxTokens > 0 ? maxTokens : 8192,
      }));
    if (!id) {
      onToast('Bitte eine Provider-ID angeben (z. B. ollama)', 'warning');
      return;
    }
    if (!url) {
      onToast('Bitte eine Server-URL angeben', 'warning');
      return;
    }
    if (chosen.length === 0) {
      onToast('Mindestens ein Modell auswählen oder manuell hinzufügen', 'warning');
      return;
    }
    setSaving(true);
    try {
      const res = await api.saveCustomProvider(id, {
        baseUrl: url,
        api: apiType,
        apiKey: apiKey.trim() || undefined,
        models: chosen,
      });
      setCustomProviders(res.providers ?? []);
      if (setAsDefault && chosen[0]) {
        await onSetDefaultModel(id, chosen[0].id);
      }
      setFormOpen(false);
      onModelsChanged();
      void runDiscovery();
      onToast(`Provider „${id}“ gespeichert (${chosen.length} ${chosen.length === 1 ? 'Modell' : 'Modelle'})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Speichern fehlgeschlagen', 'error');
    } finally {
      setSaving(false);
    }
  };

  const unconfiguredDiscovered = discovered.filter((d) => !d.alreadyConfigured);

  return (
    <div>
      <div
        className={styles.sectionHead}
        style={{ marginBottom: 6 }}
      >
        <div className={styles.groupTitle} style={{ marginBottom: 0 }}>
          Lokale & eigene Modell-Server (~/.micropi/agent/models.json)
        </div>
        <button
          type="button"
          className="dsh-chip"
          style={{ height: 22, fontSize: 11.5 }}
          disabled={scanning}
          onClick={() => void runDiscovery()}
        >
          {scanning ? 'Suche…' : 'Lokal suchen'}
        </button>
      </div>

      {/* Auto-discovered running local servers ready for 1-click connect */}
      {unconfiguredDiscovered.length > 0 && (
        <div className={styles.card} style={{ marginBottom: 10 }}>
          {unconfiguredDiscovered.map((srv) => (
            <div key={srv.presetId} className={styles.row}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--green)',
                      flex: 'none',
                    }}
                  />
                  <span className={styles.label}>{srv.label} erkannt</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                    {srv.models.length} {srv.models.length === 1 ? 'Modell' : 'Modelle'}
                  </span>
                </div>
                <div className={`${styles.desc} mono`}>{srv.baseUrl}</div>
              </div>
              <div className={styles.inlineRow}>
                <button
                  type="button"
                  className="dsh-chip"
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => openDiscoveredForEdit(srv)}
                >
                  Anpassen
                </button>
                <button
                  type="button"
                  className="dsh-primary-btn"
                  style={{ height: 24, fontSize: 11.5, padding: '0 10px' }}
                  disabled={syncingId === srv.presetId}
                  onClick={() => void quickConnectDiscovered(srv)}
                >
                  {syncingId === srv.presetId ? '…' : 'Einbinden'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 1-click preset pills */}
      <div className={styles.presetBar} style={{ marginBottom: 10 }}>
        {PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={styles.extPill}
            data-selected={String(formOpen && providerId === preset.id)}
            onClick={() => openPreset(preset)}
          >
            + {preset.label}
          </button>
        ))}
      </div>

      {/* Inline add / edit form */}
      {formOpen && (
        <div className={styles.providerForm} style={{ marginBottom: 10 }}>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Provider-ID</span>
              <input
                type="text"
                className="dsh-input mono"
                placeholder="z. B. ollama, lm-studio"
                value={providerId}
                disabled={editingExisting}
                onChange={(e) => setProviderId(e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>API-Typ</span>
              <select
                className="dsh-select"
                value={apiType}
                onChange={(e) => setApiType(e.target.value)}
              >
                <option value="openai-completions">OpenAI-kompatibel (Standard)</option>
                <option value="openai-responses">OpenAI Responses</option>
                <option value="anthropic-messages">Anthropic-kompatibel</option>
              </select>
            </label>
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>Server-URL</span>
            <div className={styles.inlineRow}>
              <input
                type="text"
                className="dsh-input mono"
                style={{ flex: 1 }}
                placeholder="http://127.0.0.1:11434/v1"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void probeIntoForm(baseUrl, apiType, apiKey);
                  }
                }}
              />
              <button
                type="button"
                className="dsh-chip"
                style={{ border: '0.5px solid var(--border-l3)' }}
                disabled={probing || !baseUrl.trim()}
                onClick={() => void probeIntoForm(baseUrl, apiType, apiKey)}
              >
                {probing ? 'Prüfe…' : 'Modelle erkennen'}
              </button>
            </div>
          </div>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>API-Key (optional für lokale Server)</span>
            <input
              type="password"
              className="dsh-input mono"
              placeholder={
                existingKeyHint
                  ? `Unverändert lassen (${existingKeyHint})`
                  : 'Leer lassen für lokale Server oder $ENV_VAR'
              }
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>

          {probeMsg && (
            <div className={styles.probeStatus} data-ok={String(probeMsg.ok)}>
              {probeMsg.text}
            </div>
          )}

          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              Modelle ({formModels.filter((m) => m.selected).length} ausgewählt · Kontext-Fenster in Tokens)
            </span>
            {formModels.length > 0 && (
              <div className={`${styles.modelEditorList} dsh-scroll`}>
                {formModels.map((m) => (
                  <div key={m.id} className={styles.modelEditorRow}>
                    <input
                      type="checkbox"
                      checked={m.selected}
                      onChange={(e) =>
                        setFormModels((prev) =>
                          prev.map((x) =>
                            x.id === m.id ? { ...x, selected: e.target.checked } : x,
                          ),
                        )
                      }
                    />
                    <span className={styles.modelIdText} title={m.id}>
                      {m.id}
                    </span>
                    <button
                      type="button"
                      className="dsh-chip"
                      data-on={String(m.reasoning)}
                      style={{ height: 21, fontSize: 10.5, padding: '0 6px' }}
                      title="Unterstützt Thinking / Reasoning"
                      onClick={() =>
                        setFormModels((prev) =>
                          prev.map((x) =>
                            x.id === m.id ? { ...x, reasoning: !x.reasoning } : x,
                          ),
                        )
                      }
                    >
                      Thinking
                    </button>
                    <input
                      type="number"
                      min={1024}
                      step={1024}
                      className={styles.ctxInput}
                      title="Context Window (Tokens)"
                      value={m.contextWindow}
                      onChange={(e) => {
                        const val = Math.max(1024, Number(e.target.value) || 32768);
                        setFormModels((prev) =>
                          prev.map((x) => (x.id === m.id ? { ...x, contextWindow: val } : x)),
                        );
                      }}
                    />
                    <button
                      type="button"
                      className="dsh-icon-btn"
                      style={{ width: 20, height: 20 }}
                      title="Entfernen"
                      onClick={() =>
                        setFormModels((prev) => prev.filter((x) => x.id !== m.id))
                      }
                    >
                      <CloseIcon size={10} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className={styles.inlineRow} style={{ marginTop: 2 }}>
              <input
                type="text"
                className="dsh-input mono"
                style={{ flex: 1 }}
                placeholder="Modell-ID manuell hinzufügen (z. B. qwen2.5-coder:14b)"
                value={manualModelId}
                onChange={(e) => setManualModelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addManualModel();
                  }
                }}
              />
              <button
                type="button"
                className="dsh-chip"
                disabled={!manualModelId.trim()}
                onClick={addManualModel}
              >
                <PlusIcon size={12} />
                <span>Hinzufügen</span>
              </button>
            </div>
          </div>

          <div className={styles.sectionHead} style={{ paddingTop: 2 }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 11.5,
                color: 'var(--ink-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={setAsDefault}
                onChange={(e) => setSetAsDefault(e.target.checked)}
              />
              <span>Erstes Modell als Standard setzen</span>
            </label>
            <div className={styles.inlineRow}>
              <button
                type="button"
                className="dsh-chip"
                onClick={() => setFormOpen(false)}
              >
                Abbrechen
              </button>
              <button
                type="button"
                className="dsh-primary-btn"
                disabled={saving}
                onClick={() => void saveForm()}
              >
                {saving ? 'Speichere…' : 'Speichern'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Existing saved providers from models.json */}
      <div className={styles.card}>
        {customProviders.length === 0 ? (
          <div className={styles.row}>
            <div className={styles.desc}>
              Noch kein lokaler Provider eingebunden. Oben ein Preset wählen (z. B. Ollama, LM Studio, llama.cpp) oder per „Lokal suchen“ automatisch erkennen.
            </div>
          </div>
        ) : (
          customProviders.map((p) => (
            <div key={p.id} className={styles.row}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--green)',
                      flex: 'none',
                    }}
                  />
                  <span className={styles.label}>{p.id}</span>
                  <span className={styles.extTag}>
                    {p.models.length} {p.models.length === 1 ? 'Modell' : 'Modelle'}
                  </span>
                </div>
                <div
                  className={`${styles.desc} mono`}
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  title={p.baseUrl}
                >
                  {p.baseUrl}
                  {p.models.length > 0
                    ? ` · ${p.models
                        .slice(0, 2)
                        .map((m) => m.id)
                        .join(', ')}${p.models.length > 2 ? ` +${p.models.length - 2}` : ''}`
                    : ''}
                </div>
              </div>
              <div className={styles.inlineRow} style={{ flex: 'none' }}>
                <button
                  type="button"
                  className="dsh-chip"
                  style={{ height: 23, fontSize: 11.5 }}
                  disabled={syncingId === p.id}
                  title="Modelle vom Server neu laden"
                  onClick={() => void syncExistingProvider(p)}
                >
                  {syncingId === p.id ? '…' : 'Sync'}
                </button>
                <button
                  type="button"
                  className="dsh-chip"
                  style={{ height: 23, fontSize: 11.5 }}
                  onClick={() => openEdit(p)}
                >
                  Bearbeiten
                </button>
                <button
                  type="button"
                  className="dsh-chip"
                  style={{ height: 23, fontSize: 11.5, color: 'var(--red)' }}
                  onClick={() => void removeProvider(p.id)}
                >
                  Entfernen
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
