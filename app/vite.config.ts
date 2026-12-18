import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { stampRentalShellCacheName } from './src/server/pwa/rental-shell-cache.js';

// Client build only. The API server (src/server) serves dist/client in production mode.
// Loopback dev-server origins only; any other Origin is forwarded unchanged and rejected by the API.
const DEV_ORIGINS = new Set(['http://127.0.0.1:5173', 'http://localhost:5173']);

/**
 * Names the rental screen's offline copy in the built service worker from the files it keeps (2026-12-11,
 * src/server/pwa/rental-shell-cache.ts). Runs once the client is written (the public folder is copied by then); an
 * error stops the build, so a worker with the source's name never goes out.
 */
function rentalShellCacheName(): Plugin {
  let outDir = '';
  let publicDir = '';
  return {
    name: 'iyakusai-rental-shell-cache-name',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      publicDir = config.publicDir;
    },
    writeBundle() {
      const name = stampRentalShellCacheName({
        builtWorker: path.join(outDir, 'sw.js'),
        sourceWorker: path.join(publicDir, 'sw.js'),
        webDir: fileURLToPath(new URL('./src/rental-web', import.meta.url)),
      });
      this.info(`sw.js: 物品画面のキャッシュの名前 ${name}`);
    },
  };
}

/** The id of the list of a build's files in its page (src/pwa/sw.js keeps the files it names). */
export const BUILD_FILES_ID = 'iyakusai-build-files';

/**
 * Writes the list of every file of the build under assets/ into the page (2026-12-18, #315). The tabs' screens are
 * files the page itself does not name (they load when first opened); the service worker keeps the files the page it
 * keeps names, so without this list it would let go of every screen's file each time it keeps the page. A data block:
 * never run, so the page's script-src is unchanged.
 */
function buildFileList(): Plugin {
  let base = '/';
  return {
    name: 'iyakusai-build-file-list',
    apply: 'build',
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const files = Object.keys(ctx.bundle ?? {})
          .filter((file) => file.startsWith('assets/'))
          .sort()
          .map((file) => `${base}${file}`);
        return [{ tag: 'script', attrs: { type: 'application/json', id: BUILD_FILES_ID }, children: JSON.stringify(files), injectTo: 'body' }];
      },
    },
  };
}

export default defineConfig({
  root: 'src/client',
  // The installable web app's files (2026-12-04): the manifest, the icons and the service worker, copied as they are
  // to the root of the built client. The server serves the service worker itself (src/server/pwa/routes.ts). The
  // built worker's rental cache name is written by rentalShellCacheName() above.
  publicDir: '../pwa',
  plugins: [react(), rentalShellCacheName(), buildFileList()],
  build: {
    outDir: '../../dist/client',
    emptyOutDir: true,
    // One stylesheet for every screen (2026-12-18, #315): the tabs' screens load later, and their own CSS loaded with
    // them would come after the rest and change which rule wins. One file keeps the order of the rules as it was.
    cssCodeSplit: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // The API accepts only Host 127.0.0.1:5178 and a matching Origin, so the dev
    // proxy presents requests from this dev origin as same-origin API requests.
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:5178',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            if (DEV_ORIGINS.has(req.headers.origin ?? '')) proxyReq.setHeader('origin', 'http://127.0.0.1:5178');
          });
        },
      },
      // Google Tag Manager's file (2026-12-11): written by the API server from tag-manager.json (off in development).
      '/tag-manager.js': { target: 'http://127.0.0.1:5178', changeOrigin: true },
    },
  },
});
