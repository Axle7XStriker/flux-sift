import { defineManifest } from '@crxjs/vite-plugin';
import packageJson from './package.json';

// Chrome displays the package version in the installed extension details.
const { version } = packageJson;

// Declare the capture hook, its isolated consumers, and the background service worker.
export default defineManifest(async (env) => ({
  manifest_version: 3,
  name: env.mode === 'development' ? '[DEV] FluxSift' : 'FluxSift',
  version: version,
  description: 'Local, metadata-only profiling of supported ChatGPT fetch streams.',
  minimum_chrome_version: '111',
  background: {
    service_worker: 'src/background/index.ts',
  },
  content_scripts: [
    {
      matches: ['https://chatgpt.com/*'],
      // CRXJS bundles .iife.ts entries for synchronous injection at document_start.
      js: ['src/capture/main.iife.ts'],
      run_at: 'document_start',
      world: 'MAIN',
    },
    {
      matches: ['https://chatgpt.com/*'],
      js: ['src/panel/main.iife.ts'],
      run_at: 'document_start',
      world: 'ISOLATED',
    },
    {
      matches: ['https://chatgpt.com/*'],
      js: ['src/bridge/main.iife.ts'],
      run_at: 'document_start',
      world: 'ISOLATED',
    },
  ],
  permissions: ['storage'],
}));
