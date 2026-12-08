import { crx } from '@crxjs/vite-plugin';
import { defineConfig } from 'vite';
import manifest from './manifest.config';

export default defineConfig(({ mode }) => ({
  // CRXJS builds the declared scripts and writes the packaged manifest.
  plugins: [crx({ manifest })],
  esbuild: {
    drop: mode === 'production' ? ['console', 'debugger'] : [],
  },
  build: {
    outDir: 'dist',
    target: 'chrome111',
    sourcemap: mode === 'development',
    minify: 'esbuild',
  },
}));
