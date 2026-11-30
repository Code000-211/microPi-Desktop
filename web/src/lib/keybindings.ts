export type KeyAction =
  | 'toggleSidebar'
  | 'toggleRightPanel'
  | 'toggleTerminal'
  | 'commandPalette'
  | 'newSession'
  | 'openHostModal'
  | 'openSettings'
  | 'saveFile'
  | 'searchChat'
  | 'abort';

export type KeybindingMap = Record<KeyAction, string>;

export const DEFAULT_KEYBINDINGS: KeybindingMap = {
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
};

export const KEYBINDING_LABELS: Record<KeyAction, string> = {
  toggleSidebar: 'Toggle sidebar',
  toggleRightPanel: 'Toggle right panel',
  toggleTerminal: 'Toggle bottom terminal',
  commandPalette: 'Command palette / Quick open',
  newSession: 'New session',
  openHostModal: 'Switch host / worktree',
  openSettings: 'Open settings',
  saveFile: 'Save file',
  searchChat: 'Search in chat',
  abort: 'Abort run / close dialog',
};

export function mergeKeybindings(raw: Record<string, unknown> | null | undefined): KeybindingMap {
  const merged: KeybindingMap = { ...DEFAULT_KEYBINDINGS };
  if (!raw) return merged;
  for (const key of Object.keys(DEFAULT_KEYBINDINGS) as KeyAction[]) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) {
      merged[key] = val.trim().toLowerCase();
    } else if (Array.isArray(val) && typeof val[0] === 'string' && val[0].trim()) {
      merged[key] = val[0].trim().toLowerCase();
    }
  }
  return merged;
}

export function matchBinding(e: KeyboardEvent, bindings: KeybindingMap, action: KeyAction): boolean {
  const spec = bindings[action];
  if (!spec) return false;
  const parts = spec
    .toLowerCase()
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  const targetKey = parts[parts.length - 1];
  const needCtrl = parts.includes('ctrl') || parts.includes('cmd') || parts.includes('mod');
  const needShift = parts.includes('shift');
  const needAlt = parts.includes('alt');

  const ctrlPressed = e.ctrlKey || e.metaKey;
  if (ctrlPressed !== needCtrl) return false;
  if (e.shiftKey !== needShift) return false;
  if (e.altKey !== needAlt) return false;

  const actual = e.key.toLowerCase();
  if (targetKey === 'esc' || targetKey === 'escape') {
    return actual === 'escape';
  }
  return actual === targetKey;
}

export function formatShortcut(spec: string): string {
  return spec
    .split('+')
    .map((part) => {
      const p = part.trim().toLowerCase();
      if (p === 'ctrl' || p === 'mod') return 'Ctrl';
      if (p === 'shift') return 'Shift';
      if (p === 'alt') return 'Alt';
      if (p === 'escape' || p === 'esc') return 'Esc';
      return p.length === 1 ? p.toUpperCase() : p;
    })
    .join('+');
}
