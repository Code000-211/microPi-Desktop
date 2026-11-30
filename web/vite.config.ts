import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

const outDir = path.resolve(__dirname, '../internal/webdist/dist');

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'preserve-gitkeep',
      closeBundle() {
        fs.writeFileSync(path.join(outDir, '.gitkeep'), '');
      },
    },
  ],
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks: {
          codemirror: [
            '@codemirror/view',
            '@codemirror/state',
            '@codemirror/commands',
            '@codemirror/language',
            '@lezer/highlight',
            '@codemirror/lang-cpp',
            '@codemirror/lang-css',
            '@codemirror/lang-go',
            '@codemirror/lang-html',
            '@codemirror/lang-javascript',
            '@codemirror/lang-json',
            '@codemirror/lang-markdown',
            '@codemirror/lang-python',
            '@codemirror/lang-rust',
            '@codemirror/lang-sql',
            '@codemirror/lang-xml',
            '@codemirror/lang-yaml',
          ],
          xterm: ['@xterm/xterm', '@xterm/addon-fit'],
          highlight: ['highlight.js/lib/core'],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4177',
      '/ws': {
        target: 'ws://127.0.0.1:4177',
        ws: true,
      },
    },
  },
});
