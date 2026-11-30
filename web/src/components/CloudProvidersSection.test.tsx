import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { CloudProvidersSection } from './CloudProvidersSection';

describe('CloudProvidersSection', () => {
  it('renders provider sources and saves/deletes API keys via daemon API', async () => {
    const putSpy = vi.spyOn(api, 'putAuthProvider').mockResolvedValue({
      providers: [
        { provider: 'anthropic', configured: true, kind: 'api_key', source: 'stored' },
        { provider: 'openai', configured: true, kind: 'env', source: 'env', envConfigured: true },
      ],
    });
    const delSpy = vi.spyOn(api, 'deleteAuthProvider').mockResolvedValue({
      providers: [
        { provider: 'anthropic', configured: false },
        { provider: 'openai', configured: true, kind: 'env', source: 'env', envConfigured: true },
      ],
    });

    const onProvidersChanged = vi.fn();
    const onModelsChanged = vi.fn();
    const onToast = vi.fn();

    render(
      <CloudProvidersSection
        providers={[
          { provider: 'anthropic', configured: false },
          { provider: 'openai', configured: true, kind: 'env', source: 'env', envConfigured: true },
          { provider: 'google', configured: true, kind: 'api_key', source: 'stored' },
        ]}
        onProvidersChanged={onProvidersChanged}
        onModelsChanged={onModelsChanged}
        onToast={onToast}
      />,
    );

    expect(screen.getByText('Umgebungsvariable')).toBeInTheDocument();
    expect(screen.getByText('nicht konfiguriert')).toBeInTheDocument();
    expect(screen.getByText('auth.json')).toBeInTheDocument();

    // Set key for anthropic
    fireEvent.click(screen.getByRole('button', { name: 'Key setzen' }));
    const input = screen.getByPlaceholderText(/API-Key für anthropic/i);
    fireEvent.change(input, { target: { value: 'sk-ant-test-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));

    await waitFor(() => {
      expect(putSpy).toHaveBeenCalledWith('anthropic', 'sk-ant-test-123');
    });
    expect(onProvidersChanged).toHaveBeenCalled();
    expect(onModelsChanged).toHaveBeenCalled();

    // Remove stored key for google (only stored providers have Entfernen button)
    fireEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
    await waitFor(() => {
      expect(delSpy).toHaveBeenCalledWith('google');
    });

    putSpy.mockRestore();
    delSpy.mockRestore();
  });
});
