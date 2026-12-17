import React, { useEffect, useState } from 'react';
import { api } from '../lib/api';
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_LABELS,
  type KeyAction,
  type KeybindingMap,
} from '../lib/keybindings';
import type {
  AppUpdateStatus,
  ConfiguredPackage,
  DaemonInfo,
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
import { CloudProvidersSection } from './CloudProvidersSection';
import { LocalProvidersSection } from './LocalProvidersSection';
import styles from './SettingsModal.module.css';

interface SettingsModalProps {
  initialTab: SettingsTab;
  initialScope?: 'global' | 'project';
  workspace: Workspace | null;
  daemonInfo?: DaemonInfo | null;
  appUpdate?: AppUpdateStatus | null;
  appUpdateChecking?: boolean;
  appUpdating?: boolean;
  appRestarting?: boolean;
  sshUpdatingAlias?: string | null;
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
  onCheckAppUpdate?: (force?: boolean) => void;
  onApplyAppUpdate?: () => void;
  onRestartDaemon?: () => void;
  onUpdateSSHDaemon?: (alias: string) => void;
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
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k/wk`;
  return `${n}/wk`;
}

function formatReloadSuffix(reload?: { reloaded: number; skipped: number }): string {
  if (!reload || reload.reloaded <= 0) return '';
  return reload.reloaded === 1
    ? ' · 1 session reloaded'
    : ` · ${reload.reloaded} sessions reloaded`;
}

const DEFAULT_COMPACTION_MAX_CONTEXT = 128000;
const DEFAULT_COMPACTION_MAX_PERCENT = 80;
const DEFAULT_COMPACTION_RESERVE = 16384;
const DEFAULT_COMPACTION_KEEP_RECENT = 20000;
const COMPACTION_LIMIT_PRESETS: Array<{ value: number; label: string }> = [
  { value: 32000, label: '32k' },
  { value: 64000, label: '64k' },
  { value: 96000, label: '96k' },
  { value: 128000, label: '128k (default)' },
  { value: 200000, label: '200k' },
  { value: 256000, label: '256k' },
  { value: 400000, label: '400k' },
  { value: 512000, label: '512k' },
  { value: 1000000, label: '1M' },
];
const COMPACTION_PERCENT_PRESETS: Array<{ value: number; label: string }> = [
  { value: 50, label: '50%' },
  { value: 60, label: '60%' },
  { value: 70, label: '70%' },
  { value: 75, label: '75%' },
  { value: 80, label: '80% (default)' },
  { value: 85, label: '85%' },
  { value: 90, label: '90%' },
];

function kindIcon(kind?: string): React.ReactNode {
  if (kind === 'skill') return <BookIcon />;
  if (kind === 'theme') return <ThemeIcon />;
  return <PackageIcon />;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialTab,
  initialScope = 'global',
  workspace,
  daemonInfo = null,
  appUpdate = null,
  appUpdateChecking = false,
  appUpdating = false,
  appRestarting = false,
  sshUpdatingAlias = null,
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
  onCheckAppUpdate,
  onApplyAppUpdate,
  onRestartDaemon,
  onUpdateSSHDaemon,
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
      onToast(err instanceof Error ? err.message : 'Failed to update setting', 'error');
    }
  };

  const savePrompts = async () => {
    const effScope = promptScope === 'project' && workspace ? 'project' : 'global';
    try {
      await api.putPrompts({ system: systemText, append: appendText }, effScope, workspace?.path);
      onToast('System prompt saved');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Save failed', 'error');
    }
  };

  const installSource = async (source: string) => {
    setBusySource(source);
    try {
      const local = pkgScope === 'project' && Boolean(workspace);
      const res = await api.installPackage(source, local, workspace?.path);
      setInstalled(res.packages ?? []);
      onToast(`Installed ${source}${formatReloadSuffix(res.reload)}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Install failed', 'error');
    } finally {
      setBusySource(null);
    }
  };

  const removeSource = async (pkg: ConfiguredPackage) => {
    setBusySource(pkg.source);
    try {
      const res = await api.removePackage(pkg.source, pkg.scope === 'project', workspace?.path);
      setInstalled(res.packages ?? []);
      onToast(`Removed ${pkg.source}${formatReloadSuffix(res.reload)}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Remove failed', 'error');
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
      onToast(`Updated ${source}${formatReloadSuffix(res.reload)}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update failed', 'error');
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
          ? `${res.updates.length} update${res.updates.length === 1 ? '' : 's'} available`
          : 'All packages up to date',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update check failed', 'error');
    }
  };

  const toggleAdv = (k: string) => setAdvOpen((p) => ({ ...p, [k]: !p[k] }));
  const installedSet = new Set(
    installed.map((p) => p.source.replace(/^npm:/, '').split('@')[0] || p.source),
  );

  const hideThinking = Boolean(settings.hideThinkingBlock);
  const bgChecks = getNested(settings, ['checks', 'enabled']) !== false;
  const subagentCacheReuse = getNested(settings, ['subagents', 'cacheReuse']) !== false;
  const autoCompaction = getNested(settings, ['compaction', 'enabled']) !== false;
  const rawMaxContext = getNested(settings, ['compaction', 'maxContextTokens']);
  const rawMaxPercent = getNested(settings, ['compaction', 'maxContextPercent']);
  const rawReserve = getNested(settings, ['compaction', 'reserveTokens']);
  const rawKeepRecent = getNested(settings, ['compaction', 'keepRecentTokens']);
  const hasExplicitMaxContext =
    typeof rawMaxContext === 'number' && Number.isFinite(rawMaxContext) && rawMaxContext >= 1;
  const hasExplicitMaxPercent =
    typeof rawMaxPercent === 'number' &&
    Number.isFinite(rawMaxPercent) &&
    rawMaxPercent >= 1 &&
    rawMaxPercent <= 100;
  const compactionLimitMode: 'tokens' | 'percent' = hasExplicitMaxPercent ? 'percent' : 'tokens';
  const effectiveCompactionPercent = hasExplicitMaxPercent
    ? Math.trunc(rawMaxPercent)
    : DEFAULT_COMPACTION_MAX_PERCENT;
  const hasExplicitReserve =
    typeof rawReserve === 'number' && Number.isFinite(rawReserve) && rawReserve >= 0;
  const reserveTokens = hasExplicitReserve ? Math.trunc(rawReserve) : DEFAULT_COMPACTION_RESERVE;
  const keepRecentTokens =
    typeof rawKeepRecent === 'number' && Number.isFinite(rawKeepRecent) && rawKeepRecent >= 0
      ? Math.trunc(rawKeepRecent)
      : DEFAULT_COMPACTION_KEEP_RECENT;
  const effectiveCompactionLimit: number | null = hasExplicitMaxContext
    ? Math.trunc(rawMaxContext)
    : hasExplicitMaxPercent || hasExplicitReserve
      ? null
      : DEFAULT_COMPACTION_MAX_CONTEXT;

  const [compactionLimitDraft, setCompactionLimitDraft] = useState(
    String(effectiveCompactionLimit ?? DEFAULT_COMPACTION_MAX_CONTEXT),
  );
  const [compactionPercentDraft, setCompactionPercentDraft] = useState(
    String(effectiveCompactionPercent),
  );
  const [reserveDraft, setReserveDraft] = useState(String(reserveTokens));
  const [keepRecentDraft, setKeepRecentDraft] = useState(String(keepRecentTokens));

  useEffect(() => {
    if (effectiveCompactionLimit !== null) {
      setCompactionLimitDraft(String(effectiveCompactionLimit));
    }
  }, [effectiveCompactionLimit]);

  useEffect(() => {
    setCompactionPercentDraft(String(effectiveCompactionPercent));
  }, [effectiveCompactionPercent]);

  useEffect(() => {
    setReserveDraft(String(reserveTokens));
  }, [reserveTokens]);

  useEffect(() => {
    setKeepRecentDraft(String(keepRecentTokens));
  }, [keepRecentTokens]);

  const commitCompactionLimit = (rawValue: string) => {
    if (effectiveCompactionLimit === null) return;
    const parsed = Math.trunc(Number(rawValue));
    if (!Number.isFinite(parsed) || parsed < 1) {
      setCompactionLimitDraft(String(effectiveCompactionLimit));
      return;
    }
    if (parsed === effectiveCompactionLimit && hasExplicitMaxContext) return;
    void patchGlobal({ compaction: { maxContextTokens: parsed } });
  };

  const commitCompactionPercent = (rawValue: string) => {
    const parsed = Math.trunc(Number(rawValue));
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
      setCompactionPercentDraft(String(effectiveCompactionPercent));
      return;
    }
    if (parsed === effectiveCompactionPercent && hasExplicitMaxPercent) return;
    void patchGlobal({ compaction: { maxContextPercent: parsed, maxContextTokens: null } });
  };

  const commitReserveTokens = (rawValue: string) => {
    const parsed = Math.trunc(Number(rawValue));
    if (!Number.isFinite(parsed) || parsed < 0) {
      setReserveDraft(String(reserveTokens));
      return;
    }
    if (parsed === reserveTokens && hasExplicitReserve) return;
    const compactionPatch: Record<string, unknown> = { reserveTokens: parsed };
    if (hasExplicitMaxPercent) {
      compactionPatch.maxContextPercent = effectiveCompactionPercent;
    } else if (effectiveCompactionLimit !== null) {
      compactionPatch.maxContextTokens = effectiveCompactionLimit;
    }
    void patchGlobal({ compaction: compactionPatch });
  };

  const commitKeepRecentTokens = (rawValue: string) => {
    const parsed = Math.trunc(Number(rawValue));
    if (!Number.isFinite(parsed) || parsed < 0) {
      setKeepRecentDraft(String(keepRecentTokens));
      return;
    }
    if (parsed === keepRecentTokens && typeof rawKeepRecent === 'number') return;
    void patchGlobal({ compaction: { keepRecentTokens: parsed } });
  };

  const compactionLimitSelectValue =
    effectiveCompactionLimit === null
      ? 'model'
      : COMPACTION_LIMIT_PRESETS.some((p) => p.value === effectiveCompactionLimit)
        ? String(effectiveCompactionLimit)
        : 'custom';

  const compactionPercentSelectValue = COMPACTION_PERCENT_PRESETS.some(
    (p) => p.value === effectiveCompactionPercent,
  )
    ? String(effectiveCompactionPercent)
    : 'custom';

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
        <div className={styles.titleCell}>Settings</div>
        <div className={styles.closeCell}>
          <button type="button" className="dsh-icon-btn" title="Close (Esc)" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <nav className={`${styles.navRail} dsh-scroll`}>
          <button type="button" className={styles.navCell} data-active={String(tab === 'general')} onClick={() => setTab('general')}>
            <SlidersIcon />
            <span>General</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'models')} onClick={() => setTab('models')}>
            <ModelIcon />
            <span>Models</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'prompt')} onClick={() => setTab('prompt')}>
            <PromptIcon />
            <span>System Prompt</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'extensions')} onClick={() => setTab('extensions')}>
            <PackageIcon />
            <span>Extensions</span>
            {installed.length > 0 && <span className={styles.navCount}>{installed.length}</span>}
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'agent')} onClick={() => setTab('agent')}>
            <TerminalIcon size={14} />
            <span>Agent &amp; Checks</span>
          </button>
          <button type="button" className={styles.navCell} data-active={String(tab === 'ssh')} onClick={() => setTab('ssh')}>
            <ServerIcon />
            <span>Remote &amp; Shortcuts</span>
          </button>
        </nav>

        <div className={`${styles.body} dsh-scroll`}>
          {tab === 'general' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>General</h2>
              <div>
                <div className={styles.groupTitle}>Appearance</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div className={styles.label}>Theme</div>
                    <select
                      className="dsh-select"
                      value={prefs.theme ?? 'dark'}
                      onChange={(e) =>
                        onUpdatePrefs({ theme: e.target.value as UIPrefs['theme'] })
                      }
                    >
                      <option value="dark">Dark</option>
                      <option value="light">Light</option>
                      <option value="system">System</option>
                    </select>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Font size</div>
                      <div className={styles.desc}>Scales chat text and responses</div>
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
                    <div>
                      <div className={styles.label}>Chat width</div>
                      <div className={styles.desc}>Maximum width of the conversation and composer column</div>
                    </div>
                    <select
                      className="dsh-select"
                      value={prefs.chatWidth ?? 'wide'}
                      onChange={(e) =>
                        onUpdatePrefs({
                          chatWidth: e.target.value as 'compact' | 'wide' | 'xwide' | 'full',
                        })
                      }
                    >
                      <option value="compact">Compact (700 px)</option>
                      <option value="wide">Wide (960 px)</option>
                      <option value="xwide">Extra wide (1120 px)</option>
                      <option value="full">Full width</option>
                    </select>
                  </div>
                  <div className={styles.row}>
                    <div className={styles.label}>Collapse thinking blocks by default</div>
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
                <div className={styles.groupTitle}>Desktop &amp; Trust</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Notifications</div>
                      <div className={styles.desc}>When an agent turn or background job finishes</div>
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
                      <div className={styles.label}>Project trust</div>
                      <div className={styles.desc}>Load local extensions in new repositories</div>
                    </div>
                    <select
                      className="dsh-select"
                      value={String(settings.projectTrust ?? 'ask')}
                      onChange={(e) => void patchGlobal({ projectTrust: e.target.value })}
                    >
                      <option value="ask">Ask</option>
                      <option value="always">Always</option>
                      <option value="never">Never</option>
                    </select>
                  </div>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>App Updates</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>
                        microPi-Desktop {appUpdate?.currentVersion || daemonInfo?.desktopVersion || 'dev'}
                        {daemonInfo?.microPiVersion ? ` · µPi ${daemonInfo.microPiVersion}` : ''}
                      </div>
                      <div className={styles.desc}>
                        {appUpdate?.restartRequired
                          ? `Updated to ${appUpdate.installedVersion || appUpdate.latestVersion} — restart microPi-Desktop to apply.`
                          : appUpdate?.updateAvailable
                            ? `New release ${appUpdate.latestVersion} is available.${appUpdate.reason ? ` (${appUpdate.reason})` : ''}`
                            : appUpdate?.latestVersion
                              ? `Up to date (latest release: ${appUpdate.latestVersion}).`
                              : 'Check GitHub Releases for a newer microPi-Desktop binary.'}
                      </div>
                      {appUpdate?.releaseUrl && (
                        <div className={styles.desc} style={{ marginTop: 4 }}>
                          <a
                            href={appUpdate.releaseUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: 'var(--accent)', textDecoration: 'none' }}
                          >
                            View release notes ({appUpdate.latestVersion})
                          </a>
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      {onCheckAppUpdate && (
                        <button
                          type="button"
                          className="dsh-btn"
                          disabled={appUpdateChecking || appUpdating || appRestarting}
                          onClick={() => onCheckAppUpdate(true)}
                        >
                          {appUpdateChecking ? 'Checking…' : 'Check for updates'}
                        </button>
                      )}
                      {onApplyAppUpdate &&
                        appUpdate?.latestVersion &&
                        !appUpdate.restartRequired &&
                        (appUpdate.updateAvailable || appUpdate.currentVersion === 'dev' || appUpdate.canUpdate) && (
                          <button
                            type="button"
                            className={
                              appUpdate.updateAvailable || appUpdate.currentVersion === 'dev'
                                ? 'dsh-btn dsh-btn-primary'
                                : 'dsh-btn'
                            }
                            disabled={appUpdating || appUpdateChecking || appRestarting || !appUpdate.canUpdate}
                            title={appUpdate.canUpdate ? `Install ${appUpdate.latestVersion}` : appUpdate.reason}
                            onClick={onApplyAppUpdate}
                          >
                            {appUpdating
                              ? 'Updating…'
                              : appUpdate.updateAvailable || appUpdate.currentVersion === 'dev'
                                ? `Update to ${appUpdate.latestVersion}`
                                : `Reinstall ${appUpdate.latestVersion}`}
                          </button>
                        )}
                      {onRestartDaemon && appUpdate?.restartRequired && appUpdate.canRestart && (
                        <button
                          type="button"
                          className="dsh-btn dsh-btn-primary"
                          disabled={appRestarting || appUpdating}
                          onClick={onRestartDaemon}
                        >
                          {appRestarting ? 'Restarting…' : 'Restart daemon'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === 'models' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>Models</h2>
              <div>
                <div className={styles.groupTitle}>Defaults</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div className={styles.label}>Default model</div>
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
                      <option value="">Automatic (microPi)</option>
                      {models
                        .filter(
                          (m) =>
                            m.available ||
                            (defaultProvider === m.provider && defaultModel === m.id),
                        )
                        .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
                        .map((m) => (
                          <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                            {m.name} ({m.provider})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className={styles.row}>
                    <div className={styles.label}>Thinking level</div>
                    <select
                      className="dsh-select"
                      value={defaultThinking}
                      onChange={(e) => void patchGlobal({ defaultThinkingLevel: e.target.value })}
                    >
                      <option value="high">High</option>
                      <option value="medium">Medium</option>
                      <option value="low">Low</option>
                      <option value="minimal">Minimal</option>
                      <option value="off">Off</option>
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

              <CloudProvidersSection
                providers={providers}
                onProvidersChanged={setProviders}
                onModelsChanged={onModelsChanged}
                onToast={onToast}
              />

              <div>
                <button type="button" className={styles.advToggle} onClick={() => toggleAdv('models')}>
                  <ChevronRightIcon
                    size={11}
                    style={{
                      transform: advOpen.models ? 'rotate(90deg)' : undefined,
                      transition: 'transform 120ms ease',
                    }}
                  />
                  <span>Advanced (Transport, Cache Retention)</span>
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
                      <div className={styles.label}>Prompt cache retention</div>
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
                <h2 className={styles.heading}>System Prompt</h2>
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
                      {workspace?.name ?? 'Project'}
                    </button>
                  </div>
                  <button type="button" className="dsh-primary-btn" onClick={() => void savePrompts()}>
                    Save
                  </button>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>
                  Additional instructions (<span className="mono">{prompts?.appendPath ?? 'APPEND_SYSTEM.md'}</span>)
                </div>
                <div className={styles.cardPad}>
                  <textarea
                    className={styles.promptTextarea}
                    rows={6}
                    placeholder="Append extra instructions to the default µPi system prompt…"
                    value={appendText}
                    onChange={(e) => setAppendText(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <button type="button" className={styles.advToggle} onClick={() => toggleAdv('sys')}>
                  <ChevronRightIcon size={11} />
                  <span>Replace default system prompt completely (SYSTEM.md)</span>
                </button>
                {advOpen.sys && (
                  <div className={styles.cardPad} style={{ marginTop: 8 }}>
                    <textarea
                      className={styles.promptTextarea}
                      rows={4}
                      placeholder="Empty = keep default µPi system prompt…"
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
                          Open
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
                    {workspace && <option value="project">Only {workspace.name}</option>}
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
                    placeholder="npm:pkg, git:https://…, or local path"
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
                    Install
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
                    pi.dev Catalog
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
                    Installed ({installed.length})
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
                  Check updates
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
                        placeholder="Search on pi.dev…"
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
                          {k === 'all' ? 'All' : k === 'extension' ? 'Ext' : k[0].toUpperCase() + k.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>

                  {catalogLoading ? (
                    <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      Searching pi.dev…
                    </div>
                  ) : catalog.length === 0 ? (
                    <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      No packages found.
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
                                  Installed
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ background: 'var(--bg-active)', color: 'var(--ink-primary)' }}
                                  disabled={busySource === source}
                                  onClick={() => void installSource(source)}
                                >
                                  {busySource === source ? '…' : 'Install'}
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
                      No Pi packages installed yet.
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
                              Remove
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
              <h2 className={styles.heading}>Agent &amp; Checks</h2>
              <div>
                <div className={styles.groupTitle}>Automation</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Background compiler checks</div>
                      <div className={styles.desc}>Go, Rust, TS, Python, C/C++, and radisa</div>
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
                      <div className={styles.label}>Subagent cache reuse</div>
                      <div className={styles.desc}>
                        Allow forked subagents to share the parent conversation prefix and reuse the provider&apos;s prompt cache (saves tokens when parent and subagent use the same model with a warm cache; opt-in via fork: true)
                      </div>
                    </div>
                    <button
                      type="button"
                      className="dsh-switch"
                      data-on={String(subagentCacheReuse)}
                      onClick={() =>
                        void patchGlobal({ subagents: { cacheReuse: !subagentCacheReuse } })
                      }
                    >
                      <span className="dsh-switch-knob" />
                    </button>
                  </div>
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Auto compaction</div>
                      <div className={styles.desc}>Compaction-ahead and tool-result pruning</div>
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
                  <div className={styles.row}>
                    <div>
                      <div className={styles.label}>Compaction limit</div>
                      <div className={styles.desc}>
                        {compactionLimitMode === 'percent'
                          ? `Compacts at ${effectiveCompactionPercent}% of the active model window (capped by window - reserve)`
                          : effectiveCompactionLimit === null
                            ? 'Compacts at full model window minus reserve tokens'
                            : `Compacts at min(model window - reserve, ${effectiveCompactionLimit.toLocaleString('en-US')}) tokens`}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      <div
                        role="group"
                        aria-label="Compaction limit unit"
                        style={{
                          display: 'inline-flex',
                          borderRadius: 6,
                          border: '1px solid var(--border-l3)',
                          overflow: 'hidden',
                        }}
                      >
                        <button
                          type="button"
                          aria-pressed={compactionLimitMode === 'tokens'}
                          className="dsh-chip"
                          style={{
                            border: 0,
                            borderRadius: 0,
                            height: 26,
                            padding: '0 8px',
                            background:
                              compactionLimitMode === 'tokens' ? 'var(--bg-hover)' : 'transparent',
                            color:
                              compactionLimitMode === 'tokens'
                                ? 'var(--ink-primary)'
                                : 'var(--ink-tertiary)',
                            fontWeight: compactionLimitMode === 'tokens' ? 600 : 500,
                          }}
                          onClick={() => {
                            if (compactionLimitMode === 'tokens') return;
                            const nextTokens =
                              effectiveCompactionLimit ?? DEFAULT_COMPACTION_MAX_CONTEXT;
                            setCompactionLimitDraft(String(nextTokens));
                            void patchGlobal({
                              compaction: {
                                maxContextTokens: nextTokens,
                                maxContextPercent: null,
                              },
                            });
                          }}
                        >
                          Tokens
                        </button>
                        <button
                          type="button"
                          aria-pressed={compactionLimitMode === 'percent'}
                          className="dsh-chip"
                          style={{
                            border: 0,
                            borderLeft: '1px solid var(--border-l3)',
                            borderRadius: 0,
                            height: 26,
                            padding: '0 8px',
                            background:
                              compactionLimitMode === 'percent' ? 'var(--bg-hover)' : 'transparent',
                            color:
                              compactionLimitMode === 'percent'
                                ? 'var(--ink-primary)'
                                : 'var(--ink-tertiary)',
                            fontWeight: compactionLimitMode === 'percent' ? 600 : 500,
                          }}
                          onClick={() => {
                            if (compactionLimitMode === 'percent') return;
                            const nextPct = effectiveCompactionPercent;
                            setCompactionPercentDraft(String(nextPct));
                            void patchGlobal({
                              compaction: {
                                maxContextPercent: nextPct,
                                maxContextTokens: null,
                              },
                            });
                          }}
                        >
                          %
                        </button>
                      </div>

                      {compactionLimitMode === 'percent' ? (
                        <>
                          <select
                            aria-label="Compaction limit percent preset"
                            className="dsh-select"
                            style={{ width: 132 }}
                            value={compactionPercentSelectValue}
                            onChange={(e) => {
                              const v = e.target.value;
                              if (v !== 'custom') {
                                const next = Number(v);
                                setCompactionPercentDraft(String(next));
                                void patchGlobal({
                                  compaction: { maxContextPercent: next, maxContextTokens: null },
                                });
                              }
                            }}
                          >
                            {COMPACTION_PERCENT_PRESETS.map((p) => (
                              <option key={p.value} value={String(p.value)}>
                                {p.label}
                              </option>
                            ))}
                            {compactionPercentSelectValue === 'custom' && (
                              <option value="custom">Custom</option>
                            )}
                          </select>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <input
                              aria-label="Compaction limit percent"
                              type="number"
                              min={1}
                              max={100}
                              step={5}
                              className="dsh-input mono"
                              style={{ width: 72 }}
                              value={compactionPercentDraft}
                              onChange={(e) => setCompactionPercentDraft(e.target.value)}
                              onBlur={(e) => commitCompactionPercent(e.currentTarget.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                            <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>%</span>
                          </div>
                        </>
                      ) : (
                        <>
                          <select
                            aria-label="Compaction limit preset"
                            className="dsh-select"
                            style={{ width: 132 }}
                            value={compactionLimitSelectValue}
                            onChange={(e) => {
                              const v = e.target.value;
                              if (v === 'model') {
                                void patchGlobal({
                                  compaction: { maxContextTokens: null, reserveTokens },
                                });
                              } else if (v !== 'custom') {
                                const next = Number(v);
                                setCompactionLimitDraft(String(next));
                                void patchGlobal({ compaction: { maxContextTokens: next } });
                              }
                            }}
                          >
                            {COMPACTION_LIMIT_PRESETS.map((p) => (
                              <option key={p.value} value={String(p.value)}>
                                {p.label}
                              </option>
                            ))}
                            {compactionLimitSelectValue === 'custom' && (
                              <option value="custom">Custom</option>
                            )}
                            <option value="model">Model window</option>
                          </select>
                          {effectiveCompactionLimit !== null && (
                            <input
                              aria-label="Compaction limit tokens"
                              type="number"
                              min={1000}
                              step={1000}
                              className="dsh-input mono"
                              style={{ width: 100 }}
                              value={compactionLimitDraft}
                              onChange={(e) => setCompactionLimitDraft(e.target.value)}
                              onBlur={(e) => commitCompactionLimit(e.currentTarget.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <div className={styles.groupTitle}>Shell &amp; Media</div>
                <div className={styles.card}>
                  <div className={styles.row}>
                    <div className={styles.label}>Default shell</div>
                    <input
                      type="text"
                      className="dsh-input mono"
                      style={{ width: 150 }}
                      defaultValue={shellPath}
                      onBlur={(e) => void patchGlobal({ shellPath: e.target.value })}
                    />
                  </div>
                  <div className={styles.row}>
                    <div className={styles.label}>Auto-resize images</div>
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
                      <div className={styles.label}>Max concurrent subagents</div>
                      <div className={styles.desc}>Subagents running in parallel per session</div>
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
                      <div className={styles.label}>Max nesting depth</div>
                      <div className={styles.desc}>Sentinel → Orchestrator → Worker (default: 3)</div>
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
                      <div className={styles.label}>Model tier: {tier}</div>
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
                        <option value="">Inherit from session</option>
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
                  <span>Role overrides (Sentinel, Orchestrator, Worker, Challenger, Verifier)</span>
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
                              <option value="">Default (inherit)</option>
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
                      <div className={styles.label}>/goal max rounds</div>
                      <div className={styles.desc}>Pauses autonomous /goal after this many rounds</div>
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
                      <div className={styles.label}>/goal max duration (min) / cost (USD)</div>
                      <div className={styles.desc}>0 = unlimited</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="number"
                        min={0}
                        className="dsh-input mono"
                        style={{ width: 70 }}
                        title="Max duration in minutes"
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
                        title="Max cost in USD"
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
                      <div className={styles.label}>/goal verifier subagent</div>
                      <div className={styles.desc}>Independent check before goal_complete</div>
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
                      <div className={styles.label}>/teamwork watchdog (heartbeat / stall sec)</div>
                      <div className={styles.desc}>Monitors and restarts stalled orchestrators</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="number"
                        min={10}
                        className="dsh-input mono"
                        style={{ width: 70 }}
                        title="Heartbeat interval (sec)"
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
                        title="Stall timeout (sec)"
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
                      <div className={styles.label}>/deep challenger critic pass</div>
                      <div className={styles.desc}>Cross-check by an independent critic subagent</div>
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
                  <span>Advanced (Steering, Follow-up, Compaction Tokens)</span>
                </button>
                {advOpen.agent && (
                  <div className={styles.card} style={{ marginTop: 8 }}>
                    <div className={styles.row}>
                      <div className={styles.label}>Steering mode</div>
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
                      <div className={styles.label}>Follow-up mode</div>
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
                      <div>
                        <div className={styles.label}>Compaction reserve tokens</div>
                        <div className={styles.desc}>Headroom kept below the model context window</div>
                      </div>
                      <input
                        aria-label="Compaction reserve tokens"
                        type="number"
                        min={0}
                        step={1024}
                        className="dsh-input mono"
                        style={{ width: 100 }}
                        value={reserveDraft}
                        onChange={(e) => setReserveDraft(e.target.value)}
                        onBlur={(e) => commitReserveTokens(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                    <div className={styles.row}>
                      <div>
                        <div className={styles.label}>Compaction keep recent tokens</div>
                        <div className={styles.desc}>Recent conversation tokens kept verbatim after compaction</div>
                      </div>
                      <input
                        aria-label="Compaction keep recent tokens"
                        type="number"
                        min={0}
                        step={1000}
                        className="dsh-input mono"
                        style={{ width: 100 }}
                        value={keepRecentDraft}
                        onChange={(e) => setKeepRecentDraft(e.target.value)}
                        onBlur={(e) => commitKeepRecentTokens(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'ssh' && (
            <div className={styles.section}>
              <h2 className={styles.heading}>Remote &amp; Shortcuts</h2>
              <div>
                <div className={styles.groupTitle}>SSH Hosts (~/.ssh/config)</div>
                <div className={styles.card}>
                  {sshHosts.length === 0 ? (
                    <div className={styles.row}>
                      <div className={styles.desc}>No explicit host entries found in ~/.ssh/config.</div>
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
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          {onUpdateSSHDaemon && (
                            <button
                              type="button"
                              className="dsh-chip"
                              disabled={sshUpdatingAlias !== null}
                              title={`Deploy latest upi-daemon binary to ${h.alias} and restart it`}
                              onClick={() => onUpdateSSHDaemon(h.alias)}
                            >
                              {sshUpdatingAlias === h.alias ? 'Updating…' : 'Update daemon'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="dsh-chip"
                            style={{ color: 'var(--accent)' }}
                            onClick={() => {
                              onClose();
                              onOpenHostModal();
                            }}
                          >
                            Connect
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <div className={styles.sectionHead} style={{ marginBottom: 6 }}>
                  <div className={styles.groupTitle} style={{ margin: 0 }}>
                    Keyboard Shortcuts (keybindings.json)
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
                    Reset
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
