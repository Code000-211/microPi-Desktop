import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { DirectoryPicker } from './DirectoryPicker';

describe('DirectoryPicker', () => {
  it('navigates directories, preserves path on showHidden toggle, and selects folder', async () => {
    const listSpy = vi.spyOn(api, 'listDirs').mockImplementation(async (dirPath, showHidden) => {
      if (dirPath === '/home/user/projects') {
        return {
          path: '/home/user/projects',
          parent: '/home/user',
          home: '/home/user',
          entries: [
            { name: 'microPi', path: '/home/user/projects/microPi', isDir: true, isGit: true },
            ...(showHidden
              ? [{ name: '.cache', path: '/home/user/projects/.cache', isDir: true }]
              : []),
          ],
        };
      }
      return {
        path: '/home/user',
        parent: '/home',
        home: '/home/user',
        entries: [{ name: 'projects', path: '/home/user/projects', isDir: true }],
      };
    });

    const onSelect = vi.fn();
    render(<DirectoryPicker onSelect={onSelect} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('projects')).toBeInTheDocument();
    });

    // Navigate into projects
    fireEvent.click(screen.getByText('projects'));
    await waitFor(() => {
      expect(screen.getByText('microPi')).toBeInTheDocument();
    });
    expect(screen.getByText('git')).toBeInTheDocument();

    // Toggle hidden files -> stays in /home/user/projects
    fireEvent.click(screen.getByRole('button', { name: '.*' }));
    await waitFor(() => {
      expect(screen.getByText('.cache')).toBeInTheDocument();
    });
    expect(listSpy).toHaveBeenLastCalledWith('/home/user/projects', true);

    // Select current directory
    fireEvent.click(screen.getByRole('button', { name: 'Aktuellen Ordner hinzufügen' }));
    expect(onSelect).toHaveBeenCalledWith('/home/user/projects');

    listSpy.mockRestore();
  });
});
