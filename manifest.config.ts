import { defineManifest } from '@crxjs/vite-plugin';
import packageJson from './package.json';

// Chrome displays the package version in the installed extension details.
const { version } = packageJson;
const icons = {
  16: 'icons/fluxsift-16.png',
  32: 'icons/fluxsift-32.png',
  48: 'icons/fluxsift-48.png',
  128: 'icons/fluxsift-128.png',
};

// Declare the capture hook, the isolated bridge, and the background service worker.
export default defineManifest(async (env) => ({
  manifest_version: 3,
  name: env.mode === 'development' ? '[DEV] FluxSift' : 'FluxSift',
  version: version,
  description: 'Local, metadata-only profiling of supported ChatGPT fetch streams.',
  minimum_chrome_version: '114',
  icons,
  background: {
    service_worker: 'src/background/index.ts',
  },
  // The toolbar action opens the extension page in Chrome's side panel.
  action: { default_title: 'Open FluxSift', default_icon: { 16: icons[16], 32: icons[32] } },
  side_panel: {
    default_path: 'src/panel/index.html',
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
      js: ['src/bridge/main.iife.ts'],
      run_at: 'document_start',
      world: 'ISOLATED',
    },
  ],
  // Identify supported tabs without requesting access to every tab's URL.
  host_permissions: ['https://chatgpt.com/*'],
  permissions: ['sidePanel', 'storage', 'webNavigation'],
}));
