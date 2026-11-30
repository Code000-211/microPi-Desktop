import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_LABELS,
  formatShortcut,
  matchBinding,
  mergeKeybindings,
} from './keybindings';
import type { KeyAction, KeybindingMap } from './keybindings';

function makeKeyEvent(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init);
}

describe('DEFAULT_KEYBINDINGS and KEYBINDING_LABELS', () => {
  it('defines exact expected defaults for all 10 actions', () => {
    expect(DEFAULT_KEYBINDINGS).toEqual({
      toggleSidebar: 'ctrl+b',
      toggleRightPanel: 'ctrl+j',
      toggleTerminal: 'ctrl+`',
      commandPalette: 'ctrl+p',
      newSession: 'ctrl+n',
      openHostModal: 'ctrl+k',
      openSettings: 'ctrl+,',
      saveFile: 'ctrl+s',
      searchChat: 'ctrl+f',
      abort: 'escape',
    });
  });

  it('provides a non-empty label for the exact same keys as DEFAULT_KEYBINDINGS', () => {
    const defaultKeys = Object.keys(DEFAULT_KEYBINDINGS).sort();
    const labelKeys = Object.keys(KEYBINDING_LABELS).sort();
    expect(labelKeys).toEqual(defaultKeys);
    for (const key of defaultKeys as KeyAction[]) {
      expect(typeof KEYBINDING_LABELS[key]).toBe('string');
      expect(KEYBINDING_LABELS[key].trim().length).toBeGreaterThan(0);
    }
  });
});

describe('mergeKeybindings', () => {
  it('returns default bindings for null, undefined, and empty object', () => {
    expect(mergeKeybindings(null)).toEqual(DEFAULT_KEYBINDINGS);
    expect(mergeKeybindings(undefined)).toEqual(DEFAULT_KEYBINDINGS);
    expect(mergeKeybindings({})).toEqual(DEFAULT_KEYBINDINGS);
  });

  it('returns a fresh copy without mutating DEFAULT_KEYBINDINGS or input', () => {
    const raw: Record<string, unknown> = { toggleSidebar: 'Ctrl+Shift+B' };
    const result = mergeKeybindings(raw);
    expect(result).not.toBe(DEFAULT_KEYBINDINGS);

    result.toggleSidebar = 'alt+x';
    expect(DEFAULT_KEYBINDINGS.toggleSidebar).toBe('ctrl+b');
    expect(raw.toggleSidebar).toBe('Ctrl+Shift+B');
  });

  it('applies partial string overrides with trimming and lowercasing', () => {
    const result = mergeKeybindings({
      toggleSidebar: 'Ctrl+Shift+B',
      saveFile: '  CTRL+S  ',
    });
    expect(result).toEqual({
      ...DEFAULT_KEYBINDINGS,
      toggleSidebar: 'ctrl+shift+b',
      saveFile: 'ctrl+s',
    });
  });

  it('supports array values by inspecting only the first element', () => {
    expect(mergeKeybindings({ newSession: ['  Alt+N  ', 'ctrl+t'] }).newSession).toBe('alt+n');
    expect(mergeKeybindings({ newSession: [] }).newSession).toBe('ctrl+n');
    expect(mergeKeybindings({ newSession: ['   ', 'alt+n'] }).newSession).toBe('ctrl+n');
    expect(mergeKeybindings({ newSession: [123, 'alt+n'] }).newSession).toBe('ctrl+n');
  });

  it('ignores invalid value types and keeps defaults', () => {
    const result = mergeKeybindings({
      toggleSidebar: '',
      toggleRightPanel: '   ',
      newSession: null,
      openHostModal: undefined,
      openSettings: 42,
      saveFile: true,
      abort: { key: 'ctrl+a' },
    });
    expect(result).toEqual(DEFAULT_KEYBINDINGS);
  });

  it('does not copy unknown action keys onto the returned map', () => {
    const result = mergeKeybindings({ unknownAction: 'ctrl+z' });
    expect('unknownAction' in result).toBe(false);
    expect(result).toEqual(DEFAULT_KEYBINDINGS);
  });
});

describe('matchBinding', () => {
  it('matches default bindings for standard key events', () => {
    expect(matchBinding(makeKeyEvent({ key: 'b', ctrlKey: true }), DEFAULT_KEYBINDINGS, 'toggleSidebar')).toBe(true);
    expect(matchBinding(makeKeyEvent({ key: ',', ctrlKey: true }), DEFAULT_KEYBINDINGS, 'openSettings')).toBe(true);
    expect(matchBinding(makeKeyEvent({ key: 'Escape' }), DEFAULT_KEYBINDINGS, 'abort')).toBe(true);
  });

  it('handles case-insensitivity and extra whitespace in specs', () => {
    expect(matchBinding(makeKeyEvent({ key: 'B', ctrlKey: true }), DEFAULT_KEYBINDINGS, 'toggleSidebar')).toBe(true);

    const custom: KeybindingMap = {
      ...DEFAULT_KEYBINDINGS,
      openHostModal: 'CTRL+SHIFT+K',
      saveFile: '  Ctrl + Alt + S  ',
    };
    expect(
      matchBinding(makeKeyEvent({ key: 'k', ctrlKey: true, shiftKey: true }), custom, 'openHostModal'),
    ).toBe(true);
    expect(
      matchBinding(makeKeyEvent({ key: 's', ctrlKey: true, altKey: true }), custom, 'saveFile'),
    ).toBe(true);
  });

  it('maps ctrl, cmd, and mod to ctrlKey || metaKey and rejects unexpected ctrl/meta', () => {
    for (const spec of ['ctrl+k', 'cmd+k', 'mod+k']) {
      const bindings: KeybindingMap = { ...DEFAULT_KEYBINDINGS, openHostModal: spec };
      expect(matchBinding(makeKeyEvent({ key: 'k', ctrlKey: true }), bindings, 'openHostModal')).toBe(true);
      expect(matchBinding(makeKeyEvent({ key: 'k', metaKey: true }), bindings, 'openHostModal')).toBe(true);
      expect(matchBinding(makeKeyEvent({ key: 'k' }), bindings, 'openHostModal')).toBe(false);
    }

    expect(matchBinding(makeKeyEvent({ key: 'Escape', ctrlKey: true }), DEFAULT_KEYBINDINGS, 'abort')).toBe(false);
    expect(matchBinding(makeKeyEvent({ key: 'Escape', metaKey: true }), DEFAULT_KEYBINDINGS, 'abort')).toBe(false);
  });

  it('matches modifiers regardless of order in spec', () => {
    const shiftFirst: KeybindingMap = { ...DEFAULT_KEYBINDINGS, openHostModal: 'shift+ctrl+k' };
    const ctrlFirst: KeybindingMap = { ...DEFAULT_KEYBINDINGS, openHostModal: 'ctrl+shift+k' };
    const allThree: KeybindingMap = { ...DEFAULT_KEYBINDINGS, openHostModal: 'alt+shift+ctrl+p' };

    expect(matchBinding(makeKeyEvent({ key: 'k', ctrlKey: true, shiftKey: true }), shiftFirst, 'openHostModal')).toBe(
      true,
    );
    expect(matchBinding(makeKeyEvent({ key: 'k', ctrlKey: true, shiftKey: true }), ctrlFirst, 'openHostModal')).toBe(
      true,
    );
    expect(
      matchBinding(makeKeyEvent({ key: 'p', ctrlKey: true, shiftKey: true, altKey: true }), allThree, 'openHostModal'),
    ).toBe(true);
  });

  it('requires exact shift and alt modifier states', () => {
    expect(
      matchBinding(makeKeyEvent({ key: 'b', ctrlKey: true, shiftKey: true }), DEFAULT_KEYBINDINGS, 'toggleSidebar'),
    ).toBe(false);
    expect(
      matchBinding(makeKeyEvent({ key: 'b', ctrlKey: true, altKey: true }), DEFAULT_KEYBINDINGS, 'toggleSidebar'),
    ).toBe(false);

    const shiftAlt: KeybindingMap = { ...DEFAULT_KEYBINDINGS, toggleSidebar: 'shift+alt+x' };
    expect(matchBinding(makeKeyEvent({ key: 'x', shiftKey: true, altKey: true }), shiftAlt, 'toggleSidebar')).toBe(
      true,
    );
    expect(matchBinding(makeKeyEvent({ key: 'x', shiftKey: true }), shiftAlt, 'toggleSidebar')).toBe(false);
    expect(matchBinding(makeKeyEvent({ key: 'x', altKey: true }), shiftAlt, 'toggleSidebar')).toBe(false);
    expect(
      matchBinding(makeKeyEvent({ key: 'x', shiftKey: true, altKey: true, ctrlKey: true }), shiftAlt, 'toggleSidebar'),
    ).toBe(false);
  });

  it('matches escape aliases, arrow/function keys, and rejects mismatched keys', () => {
    const escAlias: KeybindingMap = {
      ...DEFAULT_KEYBINDINGS,
      abort: 'esc',
      toggleSidebar: 'ctrl+esc',
      toggleRightPanel: 'alt+arrowup',
      newSession: 'f5',
    };
    expect(matchBinding(makeKeyEvent({ key: 'Escape' }), escAlias, 'abort')).toBe(true);
    expect(matchBinding(makeKeyEvent({ key: 'Escape', ctrlKey: true }), escAlias, 'toggleSidebar')).toBe(true);
    expect(matchBinding(makeKeyEvent({ key: 'ArrowUp', altKey: true }), escAlias, 'toggleRightPanel')).toBe(true);
    expect(matchBinding(makeKeyEvent({ key: 'F5' }), escAlias, 'newSession')).toBe(true);
    expect(matchBinding(makeKeyEvent({ key: 'a', ctrlKey: true }), DEFAULT_KEYBINDINGS, 'toggleSidebar')).toBe(false);
  });

  it('returns false for empty, whitespace-only, or malformed binding specs', () => {
    for (const bad of ['', '   ', '+++']) {
      const bindings: KeybindingMap = { ...DEFAULT_KEYBINDINGS, abort: bad };
      expect(matchBinding(makeKeyEvent({ key: 'Escape' }), bindings, 'abort')).toBe(false);
    }
  });
});

describe('formatShortcut', () => {
  it('formats standard modifiers and single-character keys', () => {
    expect(formatShortcut('ctrl+b')).toBe('Ctrl+B');
    expect(formatShortcut('mod+k')).toBe('Ctrl+K');
    expect(formatShortcut('ctrl+shift+s')).toBe('Ctrl+Shift+S');
    expect(formatShortcut('ctrl+alt+p')).toBe('Ctrl+Alt+P');
    expect(formatShortcut('ctrl+,')).toBe('Ctrl+,');
  });

  it('formats escape aliases as Esc', () => {
    expect(formatShortcut('escape')).toBe('Esc');
    expect(formatShortcut('esc')).toBe('Esc');
    expect(formatShortcut('shift+esc')).toBe('Shift+Esc');
  });

  it('normalizes case and surrounding whitespace', () => {
    expect(formatShortcut('  CTRL + SHIFT + b  ')).toBe('Ctrl+Shift+B');
  });

  it('preserves multi-character non-modifier keys, cmd, and empty strings', () => {
    expect(formatShortcut('enter')).toBe('enter');
    expect(formatShortcut('f12')).toBe('f12');
    expect(formatShortcut('cmd+k')).toBe('cmd+K');
    expect(formatShortcut('')).toBe('');
  });
});
