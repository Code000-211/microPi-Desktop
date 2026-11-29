import React, { useEffect, useRef } from 'react';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';

interface CodeEditorProps {
  path: string;
  value: string;
  theme: 'dark' | 'light';
  onChange: (next: string) => void;
  onSave: () => void;
}

function languageForPath(path: string): Extension[] {
  const lower = path.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) {
    return [javascript({ typescript: true, jsx: lower.endsWith('.tsx') })];
  }
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs')) {
    return [javascript({ jsx: lower.endsWith('.jsx') })];
  }
  if (lower.endsWith('.json')) return [json()];
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return [markdown()];
  return [];
}

export const CodeEditor: React.FC<CodeEditorProps> = ({ path, value, theme, onChange, onSave }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const dshTheme = EditorView.theme(
      {
        '&': {
          height: '100%',
          fontSize: '12px',
          fontFamily: 'var(--font-mono)',
          backgroundColor: 'var(--bg-base)',
          color: 'var(--ink-primary)',
        },
        '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--font-mono)' },
        '.cm-gutters': {
          backgroundColor: 'var(--bg-base)',
          color: 'var(--ink-caption)',
          borderRight: '0.5px solid var(--border-l1)',
        },
        '.cm-activeLine': { backgroundColor: 'var(--bg-hover)' },
        '.cm-cursor': { borderLeftColor: 'var(--accent)' },
      },
      { dark: theme === 'dark' },
    );

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          {
            key: 'Mod-s',
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
        ]),
        ...languageForPath(path),
        dshTheme,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            onChangeRef.current(u.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [path, theme]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  return <div ref={hostRef} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }} />;
};

export default CodeEditor;
