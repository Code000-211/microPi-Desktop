import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { DEFAULT_KEYBINDINGS } from '../lib/keybindings';
import { SettingsModal } from './SettingsModal';

describe('SettingsModal compaction limit controls', () => {
  it('allows selecting presets, typing custom token limits, switching to model window, and preserving the cap on reserve edits', async () => {
    let currentSettings: Record<string, unknown> = {};

    const getSettingsSpy = vi.spyOn(api, 'getSettings').mockImplementation(async () => ({
      scope: 'global',
      path: '/tmp/settings.json',
      settings: currentSettings,
      prefs: {},
    }));
    const getAuthSpy = vi.spyOn(api, 'getAuthProviders').mockResolvedValue({ providers: [] });
    const patchSpy = vi.spyOn(api, 'patchSettings').mockImplementation(async (payload) => {
      const next = structuredClone(currentSettings);
      const compPatch = (payload.settings?.compaction ?? {}) as Record<string, unknown>;
      const curComp = ((next.compaction as Record<string, unknown> | undefined) ?? {});
      for (const [k, v] of Object.entries(compPatch)) {
        if (v === null) {
          delete curComp[k];
        } else {
          curComp[k] = v;
        }
      }
      next.compaction = curComp;
      currentSettings = next;
      return { scope: 'global', settings: currentSettings, prefs: {} };
    });

    render(
      <SettingsModal
        initialTab="agent"
        workspace={null}
        prefs={{}}
        models={[]}
        sshHosts={[]}
        bindings={DEFAULT_KEYBINDINGS}
        onClose={vi.fn()}
        onUpdatePrefs={vi.fn()}
        onSaveKeybindings={vi.fn()}
        onOpenHostModal={vi.fn()}
        onOpenRepoFile={vi.fn()}
        onModelsChanged={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const presetSelect = (await screen.findByLabelText('Compaction limit preset')) as HTMLSelectElement;
    const tokenInput = screen.getByLabelText('Compaction limit tokens') as HTMLInputElement;
    expect(presetSelect.value).toBe('128000');
    expect(tokenInput.value).toBe('128000');

    // Editing reserve tokens while on default 128k preserves maxContextTokens: 128000.
    fireEvent.click(screen.getByText(/Advanced \(Steering, Follow-up, Compaction Tokens\)/));
    const reserveInput = screen.getByLabelText('Compaction reserve tokens') as HTMLInputElement;
    fireEvent.change(reserveInput, { target: { value: '24000' } });
    fireEvent.blur(reserveInput);
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        { settings: { compaction: { reserveTokens: 24000, maxContextTokens: 128000 } } },
        'global',
      );
    });

    // Picking a preset updates compaction.maxContextTokens.
    fireEvent.change(presetSelect, { target: { value: '256000' } });
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        { settings: { compaction: { maxContextTokens: 256000 } } },
        'global',
      );
      expect(presetSelect.value).toBe('256000');
    });

    // Typing a custom value saves exact token count.
    fireEvent.change(tokenInput, { target: { value: '180000' } });
    fireEvent.blur(tokenInput);
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        { settings: { compaction: { maxContextTokens: 180000 } } },
        'global',
      );
    });
    await waitFor(() => {
      expect(presetSelect.value).toBe('custom');
    });

    // Switching to "Model window" clears maxContextTokens while keeping reserveTokens set.
    fireEvent.change(presetSelect, { target: { value: 'model' } });
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        { settings: { compaction: { maxContextTokens: null, reserveTokens: 24000 } } },
        'global',
      );
    });
    await waitFor(() => {
      expect(screen.queryByLabelText('Compaction limit tokens')).not.toBeInTheDocument();
    });

    getSettingsSpy.mockRestore();
    getAuthSpy.mockRestore();
    patchSpy.mockRestore();
  });

  it('renders App Updates card in General tab and triggers check and apply actions', async () => {
    const getSettingsSpy = vi.spyOn(api, 'getSettings').mockResolvedValue({
      scope: 'global',
      path: '/tmp/settings.json',
      settings: {},
      prefs: {},
    });
    const getAuthSpy = vi.spyOn(api, 'getAuthProviders').mockResolvedValue({ providers: [] });
    const onCheck = vi.fn();
    const onApply = vi.fn();

    const { rerender } = render(
      <SettingsModal
        initialTab="general"
        workspace={null}
        daemonInfo={{
          hostname: 'devbox',
          agentDir: '/home/u/.micropi/agent',
          desktopVersion: 'v0.3.1',
          microPiVersion: '0.4.3',
          pigVersion: '0.8.0',
        }}
        appUpdate={{
          currentVersion: 'v0.3.1',
          latestVersion: 'v0.3.2',
          updateAvailable: true,
          canUpdate: true,
          releaseUrl: 'https://github.com/Code000-211/microPi-Desktop/releases/tag/v0.3.2',
          restartRequired: false,
          checkedAt: '2026-12-10T12:00:00Z',
        }}
        prefs={{}}
        models={[]}
        sshHosts={[]}
        bindings={DEFAULT_KEYBINDINGS}
        onClose={vi.fn()}
        onUpdatePrefs={vi.fn()}
        onSaveKeybindings={vi.fn()}
        onOpenHostModal={vi.fn()}
        onOpenRepoFile={vi.fn()}
        onModelsChanged={vi.fn()}
        onCheckAppUpdate={onCheck}
        onApplyAppUpdate={onApply}
        onToast={vi.fn()}
      />,
    );

    expect(await screen.findByText(/microPi-Desktop v0\.3\.1/)).toBeInTheDocument();
    expect(screen.getByText(/New release v0\.3\.2 is available/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(onCheck).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: 'Update to v0.3.2' }));
    expect(onApply).toHaveBeenCalledTimes(1);

    rerender(
      <SettingsModal
        initialTab="general"
        workspace={null}
        daemonInfo={{
          hostname: 'devbox',
          agentDir: '/home/u/.micropi/agent',
          desktopVersion: 'v0.3.1',
          microPiVersion: '0.4.3',
          pigVersion: '0.8.0',
        }}
        appUpdate={{
          currentVersion: 'v0.3.1',
          latestVersion: 'v0.3.2',
          installedVersion: 'v0.3.2',
          updateAvailable: false,
          canUpdate: true,
          restartRequired: true,
          checkedAt: '2026-12-10T12:00:00Z',
        }}
        prefs={{}}
        models={[]}
        sshHosts={[]}
        bindings={DEFAULT_KEYBINDINGS}
        onClose={vi.fn()}
        onUpdatePrefs={vi.fn()}
        onSaveKeybindings={vi.fn()}
        onOpenHostModal={vi.fn()}
        onOpenRepoFile={vi.fn()}
        onModelsChanged={vi.fn()}
        onCheckAppUpdate={onCheck}
        onApplyAppUpdate={onApply}
        onToast={vi.fn()}
      />,
    );

    expect(screen.getByText(/Updated to v0\.3\.2 — restart microPi-Desktop to apply/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update to v0.3.2' })).not.toBeInTheDocument();

    getSettingsSpy.mockRestore();
    getAuthSpy.mockRestore();
  });

  it('scrolls the active settings navigation tab into view on open and tab change', async () => {
    const getSettingsSpy = vi.spyOn(api, 'getSettings').mockResolvedValue({
      scope: 'global',
      path: '/tmp/settings.json',
      settings: {},
      prefs: {},
    });
    const getAuthSpy = vi.spyOn(api, 'getAuthProviders').mockResolvedValue({ providers: [] });
    const installedPackagesSpy = vi.spyOn(api, 'installedPackages').mockResolvedValue({
      packages: [],
    });
    const searchPackagesSpy = vi.spyOn(api, 'searchPackages').mockResolvedValue({
      packages: [],
    });
    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      render(
        <SettingsModal
          initialTab="extensions"
          workspace={null}
          prefs={{}}
          models={[]}
          sshHosts={[]}
          bindings={DEFAULT_KEYBINDINGS}
          onClose={vi.fn()}
          onUpdatePrefs={vi.fn()}
          onSaveKeybindings={vi.fn()}
          onOpenHostModal={vi.fn()}
          onOpenRepoFile={vi.fn()}
          onModelsChanged={vi.fn()}
          onToast={vi.fn()}
        />,
      );

      const extBtn = screen.getByRole('button', { name: /Extensions/ });
      expect(extBtn).toHaveAttribute('data-active', 'true');
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ inline: 'nearest', block: 'nearest' });
      expect(scrollIntoViewMock.mock.instances.at(-1)).toBe(extBtn);

      scrollIntoViewMock.mockClear();
      const sshBtn = screen.getByRole('button', { name: /Remote & Shortcuts/ });
      fireEvent.click(sshBtn);

      expect(sshBtn).toHaveAttribute('data-active', 'true');
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ inline: 'nearest', block: 'nearest' });
      expect(scrollIntoViewMock.mock.instances.at(-1)).toBe(sshBtn);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
      getSettingsSpy.mockRestore();
      getAuthSpy.mockRestore();
      installedPackagesSpy.mockRestore();
      searchPackagesSpy.mockRestore();
    }
  });
});
