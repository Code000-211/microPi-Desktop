import React, { useEffect, useRef } from 'react';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { cpp } from '@codemirror/lang-cpp';
import { css } from '@codemirror/lang-css';
import { go } from '@codemirror/lang-go';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';

interface CodeEditorProps {
  path: string;
  value: string;
  theme: 'dark' | 'light';
  onChange: (next: string) => void;
  onSave: () => void;
}

const dshHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--syn-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--syn-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--syn-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName], color: 'var(--syn-function)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName], color: 'var(--syn-type)' },
  { tag: [tags.attributeName, tags.propertyName, tags.tagName], color: 'var(--syn-attr)' },
  { tag: [tags.variableName, tags.self], color: 'var(--syn-variable)' },
  { tag: [tags.meta, tags.operator, tags.punctuation, tags.bracket], color: 'var(--syn-meta)' },
  { tag: tags.heading, color: 'var(--syn-function)', fontWeight: '600' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
]);

export function languageForPath(path: string): Extension[] {
  const lower = path.toLowerCase();
  if (lower.endsWith('.go')) return [go()];
  if (lower.endsWith('.rs')) return [rust()];
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return [python()];
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return [javascript({ typescript: true, jsx: lower.endsWith('.tsx') })];
  }
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return [javascript({ jsx: lower.endsWith('.jsx') })];
  }
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return [json()];
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx')) return [markdown()];
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return [css()];
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return [html()];
  if (lower.endsWith('.xml') || lower.endsWith('.svg')) return [xml()];
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return [yaml()];
  if (lower.endsWith('.sql')) return [sql()];
  if (
    lower.endsWith('.c') ||
    lower.endsWith('.h') ||
    lower.endsWith('.cc') ||
    lower.endsWith('.cpp') ||
    lower.endsWith('.cxx') ||
    lower.endsWith('.hpp') ||
    lower.endsWith('.hh')
  ) {
    return [cpp()];
  }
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
        '.cm-activeLineGutter': { backgroundColor: 'var(--bg-hover)' },
        '.cm-cursor': { borderLeftColor: 'var(--accent)' },
        '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
          backgroundColor: 'var(--accent-soft)',
        },
      },
      { dark: theme === 'dark' },
    );

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        syntaxHighlighting(dshHighlightStyle),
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
