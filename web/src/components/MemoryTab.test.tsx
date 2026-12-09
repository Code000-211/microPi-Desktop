import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import type { MemorySnapshot } from '../lib/types';
import { MemoryTab } from './MemoryTab';

const baseSettings = {
  enabled: true,
  autoRecall: true,
  autoRecallLimit: 5,
  autoRecallMaxChars: 2000,
  reviewIntervalDays: 30,
  includeSystemInRecall: true,
  checkFileStaleness: true,
};

function makeSnapshot(overrides: Partial<MemorySnapshot> = {}): MemorySnapshot {
  return {
    enabled: true,
    settings: baseSettings,
    scope_key: 'project:abc123',
    pending_count: 2,
    due_count: 1,
    candidates: [
      {
        id: 'mem_proj1',
        scope_key: 'project:abc123',
        scope_label: 'project',
        kind: 'decision',
        subject: 'build',
        predicate: 'cgo',
        value: 'CGO_ENABLED=0 static binary',
        status: 'candidate',
        valid_from: '2026-12-08T00:00:00Z',
        recorded_at: '2026-12-08T00:00:00Z',
        created_by: 'agent',
        review_interval_days: 30,
        review_due: false,
      },
      {
        id: 'mem_sys1',
        scope_key: 'system',
        scope_label: 'system',
        kind: 'fact',
        subject: 'github-tokens',
        predicate: 'location',
        value: '~/.config/gh/hosts.yml',
        status: 'candidate',
        valid_from: '2026-12-08T00:00:00Z',
        recorded_at: '2026-12-08T00:00:00Z',
        created_by: 'agent',
        review_interval_days: 30,
        review_due: false,
      },
    ],
    verified: [],
    due_for_review: [],
    tombstones: [],
    audit: [],
    ...overrides,
  };
}

describe('MemoryTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows opt-in disabled state when memory is off', async () => {
    vi.spyOn(api, 'workspaceMemory').mockResolvedValue(
      makeSnapshot({ enabled: false, settings: { ...baseSettings, enabled: false } }),
    );
    render(<MemoryTab workspaceId="ws-1" onSendCommand={vi.fn()} onToast={vi.fn()} />);
    expect(await screen.findByText(/Persistent Memory is off/i)).toBeTruthy();
  });

  it('inherits active scope (project vs system) automatically on Prompt / Document Ingest', async () => {
    vi.spyOn(api, 'workspaceMemory').mockResolvedValue(makeSnapshot());
    const ingestSpy = vi
      .spyOn(api, 'ingestMemory')
      .mockResolvedValue({ prompt: 'EXTRACTION_PROMPT' });
    const onSend = vi.fn();

    render(<MemoryTab workspaceId="ws-1" onSendCommand={onSend} onToast={vi.fn()} />);

    // Initially on Project tab -> shows project candidate, not system candidate.
    expect(await screen.findByText(/CGO_ENABLED=0 static binary/)).toBeTruthy();
    expect(screen.queryByText(/~\/\.config\/gh\/hosts\.yml/)).toBeNull();

    // Switch to System-wide tab -> shows system candidate, and Add/Ingest targets system automatically.
    fireEvent.click(screen.getByRole('button', { name: /System-wide/i }));
    expect(await screen.findByText(/~\/\.config\/gh\/hosts\.yml/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /\+ Add \/ Ingest/i }));
    expect(screen.getByText(/Target: System-wide/i)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Describe durable system-wide facts/i), {
      target: { value: 'Build server is devbox-eu' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Queue Proposals/i }));

    await waitFor(() => {
      expect(ingestSpy).toHaveBeenCalledWith('ws-1', {
        mode: 'prompt',
        target: 'system',
        prompt: 'Build server is devbox-eu',
      });
      expect(onSend).toHaveBeenCalledWith('EXTRACTION_PROMPT');
    });
  });
});
