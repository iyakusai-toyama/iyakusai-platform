import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// The name of the rental screen's offline copy in the app's service worker (src/pwa/sw.js), made by the build from the
// files it keeps (2026-12-11). Until then a person gave CACHE a new name by hand whenever the rental screen's files
// changed; forgetting it left the old screen on the phones, since the worker answers those files from its copy first.
//
// - The files are the worker's ASSETS (read from the worker itself), served from the rental screen's folder
//   (src/rental-web, copied as it is to dist/rental-web): '/rental' is index.html, '/rental/<file>' is <file>
//   (rental/routes.ts). Other files of that folder are not kept by the worker, so they leave the name alone.
// - Same files (paths and contents, line ends aside) → same name; one byte changed, a file added to or taken out of
//   ASSETS → a new name. A new name makes the worker keep the files again and delete the old copy on activate.
// - The source keeps the name SOURCE_NAME (tests and the dev server serve the source as it is). `vite build` writes the
//   made name into the built worker (dist/client/sw.js, vite.config.ts) and fails rather than ship the source's name.

/** Every name of the rental screen's copy starts with this: the worker deletes the others of its own on activate. */
export const RENTAL_SHELL_PREFIX = 'iyakusai-rental-shell-';

/** The name in the source sw.js; only the build's name goes out. */
export const RENTAL_SHELL_SOURCE_NAME = `${RENTAL_SHELL_PREFIX}source`;

// One line each; a CRLF checkout keeps its \r (`$` matches before the \n).
const CACHE_LINE = /^const CACHE = '([^'\r\n]*)';(\r?)$/gm;
const ASSETS_LINE = /^const ASSETS = \[([^\]\r\n]*)\];\r?$/gm;

/** The one match of `pattern` in the worker; anything else is a worker this code does not know how to name. */
function only(worker: string, pattern: RegExp, what: string): RegExpExecArray {
  const found = [...worker.matchAll(pattern)];
  if (found.length !== 1) throw new Error(`sw.js の ${what} の行がちょうど 1 つではありません（${found.length} 行）。`);
  return found[0]!;
}

/** The URL paths the worker keeps for the rental screen (its ASSETS), in their order. */
export function rentalShellAssets(worker: string): string[] {
  const list = only(worker, ASSETS_LINE, 'ASSETS')[1]!;
  const items = list.split(',').map((item) => item.trim());
  const paths = items.map((item) => /^'(\/rental(?:\/[A-Za-z0-9._/-]+)?)'$/.exec(item)?.[1]);
  if (paths.length === 0 || paths.some((p) => !p || p.includes('..'))) throw new Error('sw.js の ASSETS に物品画面のパスでないものがあります。');
  return paths as string[];
}

/** The file of the rental screen's folder that serves a kept URL path. */
export function rentalAssetFile(webDir: string, urlPath: string): string {
  return path.join(webDir, urlPath === '/rental' ? 'index.html' : urlPath.slice('/rental/'.length));
}

/** The name from the kept files (a missing one stops the build: the worker could not keep it either). */
export function rentalShellCacheName(worker: string, webDir: string): string {
  const hash = createHash('sha256');
  for (const urlPath of rentalShellAssets(worker)) {
    // Line ends are left out, so a checkout with CRLF names the same files the same way.
    const data = readFileSync(rentalAssetFile(webDir, urlPath)).toString('latin1').replaceAll('\r\n', '\n');
    hash.update(`${urlPath}\0${Buffer.byteLength(data, 'latin1')}\0`).update(data, 'latin1');
  }
  return `${RENTAL_SHELL_PREFIX}${hash.digest('hex').slice(0, 16)}`;
}

/** The worker with `name` in its one CACHE line; every other line stays as it is. */
export function withRentalShellCacheName(worker: string, name: string): string {
  if (!name.startsWith(RENTAL_SHELL_PREFIX) || !/^[a-z0-9-]+$/.test(name)) throw new Error('キャッシュの名前の形が正しくありません。');
  const line = only(worker, CACHE_LINE, 'CACHE');
  return `${worker.slice(0, line.index)}const CACHE = '${name}';${line[2]}${worker.slice(line.index + line[0].length)}`;
}

/**
 * The build's step (vite.config.ts): the built worker, still the source's copy, gets the name made from the rental
 * screen's files. Returns the name. Throws when the built file is not the source's copy or the name cannot be written.
 */
export function stampRentalShellCacheName(options: { builtWorker: string; sourceWorker: string; webDir: string }): string {
  const source = readFileSync(options.sourceWorker, 'utf8');
  const built = readFileSync(options.builtWorker, 'utf8');
  if (built !== source) throw new Error('ビルドした sw.js がソースの写しではありません（名前を二重に付けようとしたか、別の手順が書き換えました）。');
  if (only(source, CACHE_LINE, 'CACHE')[1] !== RENTAL_SHELL_SOURCE_NAME) throw new Error(`ソースの sw.js の CACHE は ${RENTAL_SHELL_SOURCE_NAME} にしてください（名前はビルドが付けます）。`);
  const name = rentalShellCacheName(source, options.webDir);
  writeFileSync(options.builtWorker, withRentalShellCacheName(source, name));
  return name;
}
