import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { wsUrl } from '../lib/api';

interface TerminalTabProps {
  cwd: string;
  theme: 'dark' | 'light';
}

const terminalTheme = (theme: 'dark' | 'light') =>
  theme === 'dark'
    ? {
        background: '#191a1d',
        foreground: '#e5e7eb',
        cursor: '#7aaaff',
        selectionBackground: 'rgba(122, 170, 255, 0.25)',
      }
    : {
        background: '#f9fafb',
        foreground: '#0f1115',
        cursor: '#4176e6',
        selectionBackground: 'rgba(65, 118, 230, 0.20)',
      };

export const TerminalTab: React.FC<TerminalTabProps> = ({ cwd, theme }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    const term = termRef.current;
    if (term) {
      term.options.theme = terminalTheme(theme);
    }
  }, [theme]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1.35,
      fontFamily: "'SF Mono', 'JetBrains Mono', 'Fira Code', Menlo, Consolas, monospace",
      theme: terminalTheme(themeRef.current),
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      // Container may be hidden or zero-sized on initial mount.
    }

    const url = wsUrl('/ws/pty', {
      cwd: cwd || '',
      cols: String(term.cols || 80),
      rows: String(term.rows || 24),
    });
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data) as { type?: string; message?: string };
          if (msg.type === 'error' && msg.message) {
            term.writeln(`\r\n[PTY error] ${msg.message}`);
          } else if (msg.type === 'exit') {
            term.writeln('\r\n[Process exited]');
          }
        } catch {
          term.write(ev.data);
        }
      }
    };
    ws.onerror = () => {
      term.writeln('\r\n[Terminal connection failed]');
    };

    const encoder = new TextEncoder();
    const disp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encoder.encode(data));
      }
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      disp.dispose();
      ws.close();
      if (termRef.current === term) termRef.current = null;
      term.dispose();
    };
  }, [cwd]);

  return <div ref={hostRef} style={{ width: '100%', height: '100%' }} />;
};

export default TerminalTab;
