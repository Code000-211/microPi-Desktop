import React, { useEffect, useState } from 'react';
import { api } from '../lib/api';
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_LABELS,
  type KeyAction,
  type KeybindingMap,
} from '../lib/keybindings';
import type {
  ConfiguredPackage,
  ModelSummary,
  PackageUpdate,
  PiCatalogHit,
  PromptsPayload,
  ProviderAuthStatus,
  SettingsTab,
  SSHHost,
  UIPrefs,
  Workspace,
} from '../lib/types';
import {
  BookIcon,
  ChevronRightIcon,
  CloseIcon,
  ModelIcon,
  PackageIcon,
  PromptIcon,
  SearchIcon,
  ServerIcon,
  SlidersIcon,
  TerminalIcon,
  ThemeIcon,
} from './Icons';
import { LocalProvidersSection } from './LocalProvidersSection';
import styles from './SettingsModal.module.css';

interface SettingsModalProps {
  initialTab: SettingsTab;
  initialScope?: 'global' | 'project';
  workspace: Workspace | null;
  prefs: UIPrefs;
  models: ModelSummary[];
  sshHosts: SSHHost[];
  bindings: KeybindingMap;
  onClose: () => void;
  onUpdatePrefs: (patch: UIPrefs) => void;
  onSaveKeybindings: (next: KeybindingMap) => void;
  onOpenHostModal: () => void;
  onOpenRepoFile: (relPath: string) => void;
  onModelsChanged: () => void;
  onDefaultModelChanged?: (provider: string, id: string) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
}

function getNested(obj: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function formatDownloads(n?: number): string {
  if (!n) return '';
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace('.', ',')}k/Wo.`;
  return `${n}/Wo.`;
}

function kindIcon(kind?: string): React.ReactNode {
  if (kind === 'skill') return <BookIcon />;
  if (kind === 'theme') return <ThemeIcon />;
  return <PackageIcon />;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialTab,
  initialScope = 'global',
  workspace,
  prefs,
  models,
  sshHosts,
  bindings,
  onClose,
  onUpdatePrefs,
  onSaveKeybindings,
  onOpenHostModal,
  onOpenRepoFile,
  onModelsChanged,
  onDefaultModelChanged,
  onToast,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [providers, setProviders] = useState<ProviderAuthStatus[]>([]);
  const [advOpen, setAdvOpen] = useState<Record<string, boolean>>({});

  // Prompt editor state
  const [promptScope, setPromptScope] = useState<'global' | 'project'>(
    initialScope === 'project' && workspace ? 'project' : 'global',
  );
  const [prompts, setPrompts] = useState<PromptsPayload | null>(null);
  const [appendText, setAppendText] = useState('');
  const [systemText, setSystemText] = useState('');

  // Extensions (pi.dev) state
  const [extTab, setExtTab] = useState<'discover' | 'installed'>('discover');
  const [pkgScope, setPkgScope] = useState<'global' | 'project'>(
    initialScope === 'project' && workspace ? 'project' : 'global',
  );
  const [pkgQuery, setPkgQuery] = useState('');
  const [pkgKind, setPkgKind] = useState<'all' | 'extension' | 'skill' | 'prompt' | 'theme'>('all');
  const [catalog, setCatalog] = useState<PiCatalogHit[]>([]);
  const [installed, setInstalled] = useState<ConfiguredPackage[]>([]);
  const [updates, setUpdates] = useState<PackageUpdate[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [busySource, setBusySource] = useState<string | null>(null);
  const [customUrlOpen, setCustomUrlOpen] = useState(false);
  const [customUrl, setCustomUrl] = useState('');

  // Editable keybindings draft
  const [kbDraft, setKbDraft] = useState<KeybindingMap>(bindings);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const scope = initialScope === 'project' && workspace ? 'project' : 'global';
    setPromptScope(scope);
    setPkgScope(scope);
  }, [initialScope, workspace]);

  useEffect(() => {
    setKbDraft(bindings);
  }, [bindings]);

  useEffect(() => {
    api
      .getSettings('global')
      .then((res) => setSettings(res.settings ?? {}))
      .catch(() => {});
    api
      .getAuthProviders()
      .then((res) => setProviders(res.providers ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (tab !== 'extensions') return;
    api
      .installedPackages(workspace?.path)
      .then((res) => setInstalled(res.packages ?? []))
      .catch(() => {});
  }, [tab, workspace?.path]);

  useEffect(() => {
    if (tab !== 'prompt') return;
    const effScope = promptScope === 'project' && workspace ? 'project' : 'global';
    api
      .getPrompts(effScope, workspace?.path)
      .then((res) => {
        setPrompts(res);
        setAppendText(res.append ?? '');
        setSystemText(res.system ?? '');
      })
      .catch(() => {});
  }, [tab, promptScope, workspace?.path]);

  useEffect(() => {
    if (tab !== 'extensions' || extTab !== 'discover') return;
    let cancelled = false;
    setCatalogLoading(true);
    const timer = window.setTimeout(() => {
      api
        .searchPackages(pkgQuery, pkgKind)
        .then((res) => {
          if (!cancelled) setCatalog(res.packages ?? []);
        })
        .catch(() => {
          if (!cancelled) setCatalog([]);
        })
        .finally(() => {
          if (!cancelled) setCatalogLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tab, extTab, pkgQuery, pkgKind]);

  const patchGlobal = async (patch: Record<string, unknown>) => {
    try {
      const res = await api.patchSettings({ settings: patch }, 'global');
      if (res.settings) setSettings(res.settings);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Einstellung fehlgeschlagen', 'error');
    }
  };

  const savePrompts = async () => {
    const effScope = promptScope === 'project' && workspace ? 'project' : 'global';
    try {
      await api.putPrompts({ system: systemText, append: appendText }, effScope, workspace?.path);
      onToast('System-Prompt gespeichert');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Speichern fehlgeschlagen', 'error');
    }
  };

  const installSource = async (source: string) => {
    setBusySource(source);
    try {
      const local = pkgScope === 'project' && Boolean(workspace);
      const res = await api.installPackage(source, local, workspace?.path);
      setInstalled(res.packages ?? []);
      onToast(`${source} installiert`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Installation fehlgeschlagen', 'error');
    } finally {
      setBusySource(null);
    }
  };

  const removeSource = async (pkg: ConfiguredPackage) => {
    setBusySource(pkg.source);
    try {
      const res = await api.removePackage(pkg.source, pkg.scope === 'project', workspace?.path);
      setInstalled(res.packages ?? []);
      onToast(`${pkg.source} entfernt`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Entfernen fehlgeschlagen', 'error');
    } finally {
      setBusySource(null);
    }
  };

  const updateSource = async (source: string) => {
    setBusySource(source);
    try {
      const res = await api.updatePackage(source, workspace?.path);
      setInstalled(res.packages ?? []);
      setUpdates((prev) => prev.filter((u) => u.source !== source));
      onToast(`${source} aktualisiert`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update fehlgeschlagen', 'error');
    } finally {
      setBusySource(null);
    }
  };

  const checkUpdates = async () => {
    try {
      const res = await api.checkPackageUpdates(workspace?.path);
      setUpdates(res.updates ?? []);
      onToast(
        res.updates?.length
          ? `${res.updates.length} Update(s) verfügbar`
          : 'Alle Pakete aktuell',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update-Prüfung fehlgeschlagen', 'error');
    }
  };

  const toggleAdv = (k: string) => setAdvOpen((p) => ({ ...p, [k]: !p[k] }));
  const installedSet = new Set(
    installed.map((p) => p.source.replace(/^npm:/, '').split('@')[0] || p.source),
  );

  const hideThinking = Boolean(settings.hideThinkingBlock);
  const bgChecks = getNested(settings, ['checks', 'enabled']) !== false;
  const autoCompaction = getNested(settings, ['compaction', 'enabled']) !== false;
  const autoResize = getNested(settings, ['images', 'autoResize']) !== false;
  const defaultProvider = String(settings.defaultProvider ?? '');
  const defaultModel = String(settings.defaultModel ?? '');
  const defaultThinking = String(settings.defaultThinkingLevel ?? 'medium');
  const shellPath = String(settings.shellPath ?? '/bin/bash');

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.settingsPanel}>
        <div className={styles.titleCell}>Einstellungen</div>
        <div className={styles.closeCell}>
          <button type="button" className="dsh-icon-btn" title="Schließen (Esc)" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <nav className={`${styles.navRail} dsh-scroll`}>
          <button type="button" className={styles.navCell} data-active={String(tab === 'general')} onClick={() => setTab('general')}>
            <SlidersIcon />
            <span>Allgemein</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'models')} onClick={() => setTab('models')}>
            <ModelIcon />
            <span>Modelle</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'prompt')} onClick={() => setTab('prompt')}>
            <PromptIcon />
            <span>System-Prompt</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'extensions')} onClick={() => setTab('extensions')}>
            <PackageIcon />
            <span>Extensions</span>
            {installed.length > 0 && <span className={styles.navCount}>{installed.length}</span>}
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'agent')} onClick={() => setTab('agent')}>
            <TerminalIcon size={14} />
            <span>Agent & Checks</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'ssh')} onClick={() => setTab('ssh')}>
            <ServerIcon />
            <span>Remote & Tasten</span>
          </button>
        </nav>

        <div className={`${styles.body} dsh-scroll`}>
          {tab === 'general' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>Allgemein</h2>
              <div>
                <div className={styles.groupTitle}>Darstellung</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div className={styles.label}>Erscheinungsbild</div>
                    <select
                      className="dsh-select"
                      value={prefs.theme ?? 'dark'}
                      onChange={(e) =>
                        onUpdatePrefs({ theme: e.target.value as UIPrefs['theme'] })
                      }
                    >
                      <option value="dark">Dunkel</option>
                      <option value="light">Hell</option>
                      <option value="system">System</option>
                    </select>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Schriftgröße</div>
                      <div className={styles.desc}>Skaliert Chat-Text und Antworten</div>
                    </div>
                    <select
                      className="dsh-select"
                      value={String(prefs.fontSize ?? 13.5)}
                      onChange={(e) => onUpdatePrefs({ fontSize: Number(e.target.value) })}
                    >
                      <option value="12.5">12.5 px</option>
                      <option value="13.5">13.5 px</option>
                      <option value="14.5">14.5 px</option>
                      <option value="15.5">15.5 px</option>
                    </select>
                  </div>
                  <div className={styles.row}>
                    <div className={styles.label}>Thinking-Schritte standardmäßig einklappen</div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(hideThinking)}
                      onClick={() => void patchGlobal({ hideThinkingBlock: !hideThinking })}
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>Desktop & Vertrauen</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Benachrichtigungen</div>
                      <div className={styles.desc}>Wenn ein Agent-Turn oder Job fertig ist</div>
                    </div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(prefs.notifications !== false)}
                      onClick={() =>
                        onUpdatePrefs({ notifications: !(prefs.notifications !== false) })
                      }
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Projekt-Vertrauen</div>
                      <div className={styles.desc}>Lokale Extensions in neuen Repos laden</div>
                    </div>
                    <select
                      className="dsh-select"
                      value={String(settings.projectTrust ?? 'ask')}
                      onChange={(e) => void patchGlobal({ projectTrust: e.target.value })}
                    >
                      <option value="ask">Nachfragen</option>
                      <option value="always">Immer</option>
                      <option value="never">Nie</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === 'models' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>Modelle</h2>
              <div>
                <div className={styles.groupTitle}>Standard</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div className={styles.label}>Standard-Modell</div>
                    <select
                      className="dsh-select"
                      style={{ maxWidth: 260 }}
                      value={defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : ''}
                      onChange={(e) => {
                        const [p, ...rest] = e.target.value.split('/');
                        if (p && rest.length) {
                          const id = rest.join('/');
                          void patchGlobal({ defaultProvider: p, defaultModel: id });
                          onDefaultModelChanged?.(p, id);
                        }
                      }}
                    >
                      <option value="">Automatisch (microPi)</option>
                      {[...models]
                        .sort((a, b) => Number(b.available) - Number(a.available))
                        .map((m) => (
                          <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                            {m.available ? '● ' : ''}{m.name} ({m.provider})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className={styles.row}>
                    <div className={styles.label}>Thinking-Tiefe</div>
                    <select
                      className="dsh-select"
                      value={defaultThinking}
                      onChange={(e) => void patchGlobal({ defaultThinkingLevel: e.target.value })}
                    >
                      <option value="high">Hoch</option>
                      <option value="medium">Mittel</option>
                      <option value="low">Niedrig</option>
                      <option value="minimal">Minimal</option>
                      <option value="off">Aus</option>
                    </select>
                  </div>
                </div>
              </div>

              <LocalProvidersSection
                hasDefaultModel={Boolean(defaultProvider && defaultModel)}
                onSetDefaultModel={async (p, id) => {
                  await patchGlobal({ defaultProvider: p, defaultModel: id });
                  onDefaultModelChanged?.(p, id);
                }}
                onModelsChanged={onModelsChanged}
                onToast={onToast}
              />

              <div>
                <div className={styles.groupTitle}>Konfigurierte Provider (~/.micropi/agent/auth.json)</div>
                <div className={styles.card}>
                  {providers.length === 0 ? (
                    <div className={styles.row}>
                      <div className={styles.desc}>
                        Noch kein Provider in auth.json. Einrichtung per <span className="mono">upi /login</span>.
                      </div>
                    </div>
                  ) : (
                    providers.map((p) => (
                      <div key={p.provider} className={styles.row}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: '50%',
                              background: p.configured ? 'var(--green)' : 'var(--ink-caption)',
                            }}
                          />
                          <span className={styles.label}>{p.provider}</span>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                          {p.kind ?? 'configured'}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <button type="button" className={styles.advToggle} onClick={() => toggleAdv('models')}>
                  <ChevronRightIcon
                    size={11}
                    style={{
                      transform: advOpen.models ? 'rotate(90deg)' : undefined,
                      transition: 'transform 120ms ease',
                    }}
                  />
                  <span>Erweitert (Transport, Cache-Retention)</span>
                </button>
                {advOpen.models && (
                  <div className={styles.card} style={{ marginTop: 8 }}>
                    <div className={styles.row}>
                      <div className={styles.label}>Transport</div>
                      <select
                        className="dsh-select"
                        value={String(settings.transport ?? 'auto')}
                        onChange={(e) => void patchGlobal({ transport: e.target.value })}
                      >
                        <option value="auto">auto</option>
                        <option value="sse">sse</option>
                        <option value="websocket">websocket</option>
                      </select>
                    </div>
                    <div className={styles.row}>
                      <div className={styles.label}>Prompt-Cache-Retention</div>
                      <select
                        className="dsh-select"
                        value={String(settings.cacheRetention ?? 'short')}
                        onChange={(e) => void patchGlobal({ cacheRetention: e.target.value })}
                      >
                        <option value="short">short</option>
                        <option value="long">long</option>
                        <option value="none">none</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'prompt' && (
            <div className={styles.section}>
              <div className={styles.sectionHead}>
                <h2 className={styles.heading}>System-Prompt</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <div className={styles.scopeSwitch}>
                    <button
                      type="button"
                      className={styles.scopeBtn}
                      data-active={String(promptScope === 'global')}
                      onClick={() => setPromptScope('global')}
                    >
                      Global
                    </button>
                    <button
                      type="button"
                      className={styles.scopeBtn}
                      disabled={!workspace}
                      data-active={String(promptScope === 'project' && Boolean(workspace))}
                      onClick={() => setPromptScope('project')}
                    >
                      {workspace?.name ?? 'Projekt'}
                    </button>
                  </div>
                  <button type="button" className="dsh-primary-btn" onClick={() => void savePrompts()}>
                    Speichern
                  </button>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>
                  Zusatz-Anweisungen (<span className="mono">{prompts?.appendPath ?? 'APPEND_SYSTEM.md'}</span>)
                </div>
                <div className={styles.cardPad}>
                  <textarea
                    className={styles.promptTextarea}
                    rows={6}
                    placeholder="Zusätzliche Anweisungen an den µPi-Standard-Prompt anhängen…"
                    value={appendText}
                    onChange={(e) => setAppendText(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <button type="button" className={styles.advToggle} onClick={() => toggleAdv('sys')}>
                  <ChevronRightIcon size={11} />
                  <span>Standard-Prompt komplett ersetzen (SYSTEM.md)</span>
                </button>
                {advOpen.sys && (
                  <div className={styles.cardPad} style={{ marginTop: 8 }}>
                    <textarea
                      className={styles.promptTextarea}
                      rows={4}
                      placeholder="Leer = µPi-Standard-Prompt bleibt erhalten…"
                      value={systemText}
                      onChange={(e) => setSystemText(e.target.value)}
                    />
                  </div>
                )}
              </div>

              {prompts?.contextFiles && prompts.contextFiles.length > 0 && (
                <div className={styles.card}>
                  {prompts.contextFiles.map((file) => {
                    const name = file.split('/').pop() || file;
                    return (
                      <div key={file} className={styles.row}>
                        <div>
                          <div className={styles.label}>{name}</div>
                          <div className={`${styles.desc} mono`}>{file}</div>
                        </div>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ color: 'var(--accent)' }}
                          onClick={() => {
                            onClose();
                            onOpenRepoFile(name);
                          }}
                        >
                          Öffnen
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'extensions' && (
            <div className={styles.section} style={{ gap: 14 }}>
              <div className={styles.sectionHead}>
                <h2 className={styles.heading}>Extensions</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <select
                    className="dsh-select"
                    style={{ height: 24, fontSize: 11.5 }}
                    value={pkgScope}
                    onChange={(e) => setPkgScope(e.target.value as 'global' | 'project')}
                  >
                    <option value="global">Global</option>
                    {workspace && <option value="project">Nur {workspace.name}</option>}
                  </select>
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ height: 24, fontSize: 11.5, border: '0.5px solid var(--border-l2)' }}
                    onClick={() => setCustomUrlOpen((v) => !v)}
                  >
                    + URL
                  </button>
                </div>
              </div>

              {customUrlOpen && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="text"
                    className="dsh-input mono"
                    style={{ flex: 1 }}
                    placeholder="npm:pkg, git:https://…, oder lokaler Pfad"
                    value={customUrl}
                    onChange={(e) => setCustomUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && customUrl.trim()) {
                        void installSource(customUrl.trim());
                        setCustomUrl('');
                        setCustomUrlOpen(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="dsh-primary-btn"
                    disabled={!customUrl.trim() || busySource !== null}
                    onClick={() => {
                      if (!customUrl.trim()) return;
                      void installSource(customUrl.trim());
                      setCustomUrl('');
                      setCustomUrlOpen(false);
                    }}
                  >
                    Installieren
                  </button>
                </div>
              )}

              <div className={styles.subTabBar}>
                <div style={{ display: 'flex', gap: 18 }}>
                  <button
                    type="button"
                    style={{
                      height: 26,
                      border: 0,
                      background: 'transparent',
                      padding: 0,
                      fontSize: 12.5,
                      fontWeight: 500,
                      cursor: 'pointer',
                      color: extTab === 'discover' ? 'var(--accent)' : 'var(--ink-tertiary)',
                      borderBottom: extTab === 'discover' ? '1.5px solid var(--accent)' : '1.5px solid transparent',
                    }}
                    onClick={() => setExtTab('discover')}
                  >
                    pi.dev Katalog
                  </button>
                  <button
                    type="button"
                    style={{
                      height: 26,
                      border: 0,
                      background: 'transparent',
                      padding: 0,
                      fontSize: 12.5,
                      fontWeight: 500,
                      cursor: 'pointer',
                      color: extTab === 'installed' ? 'var(--accent)' : 'var(--ink-tertiary)',
                      borderBottom: extTab === 'installed' ? '1.5px solid var(--accent)' : '1.5px solid transparent',
                    }}
                    onClick={() => setExtTab('installed')}
                  >
                    Installiert ({installed.length})
                  </button>
                </div>
                <button
                  type="button"
                  style={{
                    border: 0,
                    background: 'transparent',
                    padding: '0 0 4px',
                    cursor: 'pointer',
                    fontSize: 11.5,
                    color: 'var(--ink-tertiary)',
                  }}
                  onClick={() => void checkUpdates()}
                >
                  Updates prüfen
                </button>
              </div>

              {extTab === 'discover' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className={styles.extSearchRow}>
                    <div className={styles.extSearchBox}>
                      <SearchIcon size={13} className={styles.extSearchIcon} />
                      <input
                        type="text"
                        className={styles.extSearchInput}
                        placeholder="Auf pi.dev suchen…"
                        value={pkgQuery}
                        onChange={(e) => setPkgQuery(e.target.value)}
                      />
                    </div>
                    <div className={styles.extPills}>
                      {(['all', 'extension', 'skill', 'prompt', 'theme'] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          className={styles.extPill}
                          data-selected={String(pkgKind === k)}
                          onClick={() => setPkgKind(k)}
                        >
                          {k === 'all' ? 'Alle' : k === 'extension' ? 'Ext' : k[0].toUpperCase() + k.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>

                  {catalogLoading ? (
                    <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      Durchsuche pi.dev…
                    </div>
                  ) : catalog.length === 0 ? (
                    <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      Kein Paket gefunden.
                    </div>
                  ) : (
                    <div>
                      {catalog.map((c) => {
                        const isInst = installedSet.has(c.name);
                        const source = `npm:${c.name}`;
                        return (
                          <div key={c.name} className={styles.extRow}>
                            <div className={styles.extTile}>{kindIcon(c.kinds[0])}</div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span style={{ fontSize: 12.5, fontWeight: 500 }}>{c.name}</span>
                                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                                  v{c.version}
                                </span>
                                {c.kinds.map((k) => (
                                  <span key={k} className={styles.extTag}>{k}</span>
                                ))}
                              </div>
                              <div className={styles.desc} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {c.description}
                                {c.weeklyDownloads ? ` · ${formatDownloads(c.weeklyDownloads)}` : ''}
                              </div>
                            </div>
                            <div style={{ flex: 'none' }}>
                              {isInst ? (
                                <span style={{ fontSize: 11.5, color: 'var(--green)', padding: '0 6px' }}>
                                  Installiert
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ background: 'var(--bg-active)', color: 'var(--ink-primary)' }}
                                  disabled={busySource === source}
                                  onClick={() => void installSource(source)}
                                >
                                  {busySource === source ? '…' : 'Installieren'}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div>
                  {installed.length === 0 ? (
                    <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      Noch keine Pi-Pakete installiert.
                    </div>
                  ) : (
                    installed.map((pkg) => {
                      const upd = updates.find((u) => u.source === pkg.source);
                      return (
                        <div key={`${pkg.scope}:${pkg.source}`} className={styles.extRow}>
                          <div className={styles.extTile}><PackageIcon /></div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 12.5, fontWeight: 500 }}>{pkg.source}</span>
                              <span className={styles.extTag}>{pkg.scope}</span>
                            </div>
                            {pkg.installedPath && (
                              <div className={`${styles.desc} mono`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {pkg.installedPath}
                              </div>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                            {upd && (
                              <button
                                type="button"
                                className="dsh-primary-btn"
                                style={{ height: 24, fontSize: 11.5 }}
                                disabled={busySource === pkg.source}
                                onClick={() => void updateSource(pkg.source)}
                              >
                                Update
                              </button>
                            )}
                            <button
                              type="button"
                              className="dsh-chip"
                              style={{ height: 24, fontSize: 11.5, color: 'var(--ink-tertiary)' }}
                              disabled={busySource === pkg.source}
                              onClick={() => void removeSource(pkg)}
                            >
                              Entfernen
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'agent' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>Agent & Checks</h2>
              <div>
                <div className={styles.groupTitle}>Automatik</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Hintergrund-Compiler-Checks</div>
                      <div className={styles.desc}>Go, Rust, TS, Python, C/C++ und radisa</div>
                    </div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(bgChecks)}
                      onClick={() => void patchGlobal({ checks: { enabled: !bgChecks } })}
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Auto-Kompaktierung</div>
                      <div className={styles.desc}>Compaction-Ahead und Tool-Result-Pruning</div>
                    </div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(autoCompaction)}
                      onClick={() => void patchGlobal({ compaction: { enabled: !autoCompaction } })}
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>Shell & Medien</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div className={styles.label}>Standard-Shell</div>
                    <input
                      type="text"
                      className="dsh-input mono"
                      style={{ width: 150 }}
                      defaultValue={shellPath}
                      onBlur={(e) => void patchGlobal({ shellPath: e.target.value })}
                    />
                  </div>
                  <div className={styles.row}>
                    <div className={styles.label}>Bilder automatisch skalieren</div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(autoResize)}
                      onClick={() => void patchGlobal({ images: { autoResize: !autoResize } })}
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>Subagents</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Max. parallele Subagents</div>
                      <div className={styles.desc}>Gleichzeitig laufende Subagents pro Session</div>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      className="dsh-input mono"
                      style={{ width: 80 }}
                      defaultValue={Number(getNested(settings, ['subagents', 'maxConcurrent']) ?? 6)}
                      onBlur={(e) =>
                        void patchGlobal({
                          subagents: { maxConcurrent: Math.max(1, Number(e.target.value) || 6) },
                        })
                      }
                    />
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Max. Verschachtelungstiefe</div>
                      <div className={styles.desc}>Sentinel → Orchestrator → Worker (Standard: 3)</div>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={6}
                      className="dsh-input mono"
                      style={{ width: 80 }}
                      defaultValue={Number(getNested(settings, ['subagents', 'maxDepth']) ?? 3)}
                      onBlur={(e) =>
                        void patchGlobal({
                          subagents: { maxDepth: Math.max(1, Number(e.target.value) || 3) },
                        })
                      }
                    />
                  </div>
                  {(['fast', 'balanced', 'strong'] as const).map((tier) => (
                    <div key={tier} className={styles.row}>
                      <div className={styles.label}>Modell-Tier: {tier}</div>
                      <select
                        className="dsh-select"
                        style={{ maxWidth: 220 }}
                        value={String(getNested(settings, ['subagents', 'tiers', tier]) ?? '')}
                        onChange={(e) =>
                          void patchGlobal({
                            subagents: { tiers: { [tier]: e.target.value } },
                          })
                        }
                      >
                        <option value="">Von Session erben (inherit)</option>
                        {[...models]
                          .sort((a, b) => Number(b.available) - Number(a.available))
                          .map((m) => (
                            <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                              {m.available ? '● ' : ''}{m.name} ({m.provider})
                            </option>
                          ))}
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <button type="button" className={styles.advToggle} onClick={() => toggleAdv('subagentRoles')}>
                  <ChevronRightIcon
                    size={11}
                    style={{
                      transform: advOpen.subagentRoles ? 'rotate(90deg)' : undefined,
                      transition: 'transform 120ms ease',
                    }}
                  />
                  <span>Rollen-Overrides (Sentinel, Orchestrator, Worker, Challenger, Verifier)</span>
                </button>
                {advOpen.subagentRoles && (
                  <div className={styles.card} style={{ marginTop: 8 }}>
                    {(['sentinel', 'orchestrator', 'research', 'architect', 'implementer', 'challenger', 'verifier'] as const).map(
                      (role) => (
                        <div key={role} className={styles.row}>
                          <span className={`${styles.label} mono`}>{role}</span>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            <select
                              className="dsh-select"
                              style={{ maxWidth: 165 }}
                              value={String(getNested(settings, ['subagents', 'roles', role, 'model']) ?? '')}
                              onChange={(e) =>
                                void patchGlobal({
                                  subagents: { roles: { [role]: { model: e.target.value } } },
                                })
                              }
                            >
                              <option value="">Standard (inherit)</option>
                              <option value="fast">Tier: fast</option>
                              <option value="balanced">Tier: balanced</option>
                              <option value="strong">Tier: strong</option>
                              {[...models]
                                .sort((a, b) => Number(b.available) - Number(a.available))
                                .map((m) => (
                                  <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                                    {m.available ? '● ' : ''}{m.name} ({m.provider})
                                  </option>
                                ))}
                            </select>
                            <select
                              className="dsh-select"
                              style={{ width: 92 }}
                              value={String(getNested(settings, ['subagents', 'roles', role, 'thinkingLevel']) ?? '')}
                              onChange={(e) =>
                                void patchGlobal({
                                  subagents: { roles: { [role]: { thinkingLevel: e.target.value } } },
                                })
                              }
                            >
                              <option value="">Default</option>
                              <option value="inherit">inherit</option>
                              <option value="off">off</option>
                              <option value="low">low</option>
                              <option value="medium">medium</option>
                              <option value="high">high</option>
                              <option value="xhigh">xhigh</option>
                            </select>
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                )}
              </div>

              <div>
                <div className={styles.groupTitle}>Workflows (/goal, /teamwork, /deep)</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>/goal Max. Runden</div>
                      <div className={styles.desc}>Pausiert autonomes /goal nach dieser Rundenzahl</div>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={200}
                      className="dsh-input mono"
                      style={{ width: 80 }}
                      defaultValue={Number(getNested(settings, ['workflows', 'goal', 'maxRounds']) ?? 25)}
                      onBlur={(e) =>
                        void patchGlobal({
                          workflows: { goal: { maxRounds: Math.max(1, Number(e.target.value) || 25) } },
                        })
                      }
                    />
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>/goal Max. Dauer (Min.) / Kosten (USD)</div>
                      <div className={styles.desc}>0 = unbegrenzt</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="number"
                        min={0}
                        className="dsh-input mono"
                        style={{ width: 70 }}
                        title="Max. Dauer in Minuten"
                        defaultValue={Number(getNested(settings, ['workflows', 'goal', 'maxDurationMin']) ?? 0)}
                        onBlur={(e) =>
                          void patchGlobal({
                            workflows: { goal: { maxDurationMin: Math.max(0, Number(e.target.value) || 0) } },
                          })
                        }
                      />
                      <input
                        type="number"
                        min={0}
                        step="0.5"
                        className="dsh-input mono"
                        style={{ width: 70 }}
                        title="Max. Kosten in USD"
                        defaultValue={Number(getNested(settings, ['workflows', 'goal', 'maxCostUSD']) ?? 0)}
                        onBlur={(e) =>
                          void patchGlobal({
                            workflows: { goal: { maxCostUSD: Math.max(0, Number(e.target.value) || 0) } },
                          })
                        }
                      />
                    </div>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>/goal Verifier-Subagent</div>
                      <div className={styles.desc}>Unabhängige Prüfung vor goal_complete</div>
                    </div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(getNested(settings, ['workflows', 'goal', 'runVerifierAgent']) !== false)}
                      onClick={() =>
                        void patchGlobal({
                          workflows: {
                            goal: {
                              runVerifierAgent:
                                getNested(settings, ['workflows', 'goal', 'runVerifierAgent']) === false,
                            },
                          },
                        })
                      }
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>/teamwork Watchdog (Heartbeat / Stall Sek.)</div>
                      <div className={styles.desc}>Überwachung und Neustart hängender Orchestratoren</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="number"
                        min={10}
                        className="dsh-input mono"
                        style={{ width: 70 }}
                        title="Heartbeat Intervall (Sek.)"
                        defaultValue={Number(getNested(settings, ['workflows', 'teamwork', 'heartbeatSec']) ?? 45)}
                        onBlur={(e) =>
                          void patchGlobal({
                            workflows: { teamwork: { heartbeatSec: Math.max(10, Number(e.target.value) || 45) } },
                          })
                        }
                      />
                      <input
                        type="number"
                        min={30}
                        className="dsh-input mono"
                        style={{ width: 70 }}
                        title="Stall-Timeout (Sek.)"
                        defaultValue={Number(getNested(settings, ['workflows', 'teamwork', 'stallSec']) ?? 300)}
                        onBlur={(e) =>
                          void patchGlobal({
                            workflows: { teamwork: { stallSec: Math.max(30, Number(e.target.value) || 300) } },
                          })
                        }
                      />
                    </div>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>/deep Challenger-Critic-Pass</div>
                      <div className={styles.desc}>Gegencheck durch unabhängigen Critic-Subagent</div>
                    </div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(getNested(settings, ['workflows', 'deep', 'criticPass']) !== false)}
                      onClick={() =>
                        void patchGlobal({
                          workflows: {
                            deep: {
                              criticPass: getNested(settings, ['workflows', 'deep', 'criticPass']) === false,
                            },
                          },
                        })
                      }
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <button type="button" className={styles.advToggle} onClick={() => toggleAdv('agent')}>
                  <ChevronRightIcon size={11} />
                  <span>Erweitert (Steering, Follow-Up, Compaction-Tokens)</span>
                </button>
                {advOpen.agent && (
                  <div className={styles.card} style={{ marginTop: 8 }}>
                    <div className={styles.row}>
                      <div className={styles.label}>Steering-Modus</div>
                      <select
                        className="dsh-select"
                        value={String(settings.steeringMode ?? 'one-at-a-time')}
                        onChange={(e) => void patchGlobal({ steeringMode: e.target.value })}
                      >
                        <option value="one-at-a-time">one-at-a-time</option>
                        <option value="all">all</option>
                      </select>
                    </div>
                    <div className={styles.row}>
                      <div className={styles.label}>Follow-Up-Modus</div>
                      <select
                        className="dsh-select"
                        value={String(settings.followUpMode ?? 'one-at-a-time')}
                        onChange={(e) => void patchGlobal({ followUpMode: e.target.value })}
                      >
                        <option value="one-at-a-time">one-at-a-time</option>
                        <option value="all">all</option>
                      </select>
                    </div>
                    <div className={styles.row}>
                      <div className={styles.label}>Compaction Reserve-Tokens</div>
                      <input
                        type="number"
                        className="dsh-input mono"
                        style={{ width: 100 }}
                        defaultValue={Number(getNested(settings, ['compaction', 'reserveTokens']) ?? 16384)}
                        onBlur={(e) =>
                          void patchGlobal({
                            compaction: { reserveTokens: Number(e.target.value) || 16384 },
                          })
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'ssh' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>Remote & Tasten</h2>
              <div>
                <div className={styles.groupTitle}>SSH-Hosts (~/.ssh/config)</div>
                <div className={styles.card}>
                  {sshHosts.length === 0 ? (
                    <div className={styles.row}>
                      <div className={styles.desc}>Keine konkreten Host-Einträge in ~/.ssh/config gefunden.</div>
                    </div>
                  ) : (
                    sshHosts.map((h) => (
                      <div key={h.alias} className={styles.row}>
                        <div>
                          <div className={`${styles.label} mono`}>{h.alias}</div>
                          <div className={styles.desc}>
                            {[h.user && `${h.user}@`, h.hostName || h.alias, h.port && `:${h.port}`]
                              .filter(Boolean)
                              .join('')}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ color: 'var(--accent)' }}
                          onClick={() => {
                            onClose();
                            onOpenHostModal();
                          }}
                        >
                          Verbinden
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <div className={styles.sectionHead} style={{ marginBottom: 6 }}>
                  <div className={styles.groupTitle} style={{ margin: 0 }}>
                    Tastenkürzel (keybindings.json)
                  </div>
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ height: 22, fontSize: 11 }}
                    onClick={() => {
                      setKbDraft(DEFAULT_KEYBINDINGS);
                      onSaveKeybindings(DEFAULT_KEYBINDINGS);
                    }}
                  >
                    Standard
                  </button>
                </div>
                <div className={styles.card}>
                  {(Object.keys(DEFAULT_KEYBINDINGS) as KeyAction[]).map((action) => (
                    <div key={action} className={styles.row}>
                      <span className={styles.label}>{KEYBINDING_LABELS[action]}</span>
                      <input
                        type="text"
                        className="dsh-input mono"
                        style={{ width: 112, textAlign: 'right' }}
                        value={kbDraft[action]}
                        onChange={(e) =>
                          setKbDraft((prev) => ({ ...prev, [action]: e.target.value }))
                        }
                        onBlur={() => onSaveKeybindings(kbDraft)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
