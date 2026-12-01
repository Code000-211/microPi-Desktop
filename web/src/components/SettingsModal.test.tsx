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
});
