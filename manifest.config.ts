import { defineManifest } from '@crxjs/vite-plugin';
import packageJson from './package.json';

const { version } = packageJson;

export default defineManifest(async (env) => ({
  manifest_version: 3,
  name: env.mode === 'development' ? '[DEV] FluxSift' : 'FluxSift',
  version: version,
  description: 'Local, metadata-only profiling of supported ChatGPT fetch streams.',
  minimum_chrome_version: '111',
  content_scripts: [
    {
      matches: ['https://chatgpt.com/*'],
      // CRXJS bundles .iife.ts entries for synchronous injection at document_start.
      js: ['src/capture/main.iife.ts'],
      run_at: 'document_start',
      world: 'MAIN',
    },
  ],
  permissions: ['storage'],
}));
