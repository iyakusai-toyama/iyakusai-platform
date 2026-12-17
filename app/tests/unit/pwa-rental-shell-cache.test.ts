import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RENTAL_SHELL_PREFIX,
  RENTAL_SHELL_SOURCE_NAME,
  rentalAssetFile,
  rentalShellAssets,
  rentalShellCacheName,
  stampRentalShellCacheName,
  withRentalShellCacheName,
} from '../../src/server/pwa/rental-shell-cache.js';

// The rental screen's offline copy in the app's service worker is named by the build from the files it keeps
// (2026-12-11): same files, same name; one byte changed, a new name. Run on copies in a temporary folder.
const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => readFileSync(path.resolve(ROOT, p), 'utf8');
const WORKER = read('src/pwa/sw.js');
const WEB = path.resolve(ROOT, 'src/rental-web');
const NAME = /^iyakusai-rental-shell-[0-9a-f]{16}$/;

let dir: string;
let web: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-rental-shell-'));
  web = path.join(dir, 'rental-web');
  cpSync(WEB, web, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Changes one byte of a file (the first byte becomes another). */
function touch(file: string) {
  const data = readFileSync(file);
  data[0] = data[0] === 0x20 ? 0x21 : 0x20;
  writeFileSync(file, data);
}

describe('the source worker', () => {
  it('keeps the source name and the rental files it keeps; the server serves every one of them', () => {
    expect(/^const CACHE = '([^']+)';$/m.exec(WORKER)![1]).toBe(RENTAL_SHELL_SOURCE_NAME);
    expect(RENTAL_SHELL_SOURCE_NAME.startsWith(RENTAL_SHELL_PREFIX)).toBe(true);
    const assets = rentalShellAssets(WORKER);
    expect(assets).toEqual(['/rental', '/rental/app.js', '/rental/nav.js', '/rental/styles.css', '/rental/manifest.webmanifest', '/rental/icon.svg', '/rental/vendor/jsQR.js']);
    // rental/routes.ts serves /rental from index.html and /rental/<file> from <file> of the same folder.
    const served = read('src/server/rental/routes.ts');
    for (const asset of assets) {
      const file = rentalAssetFile(WEB, asset);
      expect(existsSync(file), asset).toBe(true);
      expect(served, asset).toContain(`'${path.relative(WEB, file).split(path.sep).join('/')}'`);
    }
    // The app's own copy is not named this way.
    expect(WORKER).toContain("const APP_CACHE = 'iyakusai-app-shell-v1';");
  });

  it('the build writes the name: vite.config.ts runs the step on the built worker', () => {
    const config = read('vite.config.ts');
    expect(config).toContain("import { stampRentalShellCacheName } from './src/server/pwa/rental-shell-cache.js';");
    expect(config).toMatch(/plugins: \[react\(\), rentalShellCacheName\(\)[,\]]/);
    expect(config).toContain("apply: 'build'");
  });
});

describe('the name', () => {
  it('is the same for the same files, and has the prefix the worker cleans up by', () => {
    const name = rentalShellCacheName(WORKER, web);
    expect(name).toMatch(NAME);
    expect(rentalShellCacheName(WORKER, web)).toBe(name);
    expect(rentalShellCacheName(WORKER, WEB)).toBe(name);
  });

  it('changes when any kept file changes by one byte', () => {
    const before = rentalShellCacheName(WORKER, web);
    const seen = new Set([before]);
    for (const asset of rentalShellAssets(WORKER)) {
      const file = rentalAssetFile(web, asset);
      const original = readFileSync(file);
      touch(file);
      const after = rentalShellCacheName(WORKER, web);
      expect(after, asset).toMatch(NAME);
      expect(seen.has(after), asset).toBe(false);
      seen.add(after);
      writeFileSync(file, original);
      expect(rentalShellCacheName(WORKER, web), asset).toBe(before);
    }
  });

  it('changes when a file is added to the kept list or taken out of it', () => {
    const before = rentalShellCacheName(WORKER, web);
    const added = WORKER.replace("'/rental/vendor/jsQR.js'];", "'/rental/vendor/jsQR.js', '/rental/supplies.js'];");
    expect(rentalShellAssets(added)).toContain('/rental/supplies.js');
    expect(rentalShellCacheName(added, web)).not.toBe(before);
    const removed = WORKER.replace(", '/rental/icon.svg'", '');
    expect(rentalShellAssets(removed)).not.toContain('/rental/icon.svg');
    expect(rentalShellCacheName(removed, web)).not.toBe(before);
  });

  it('stays when a file the worker does not keep changes, or when the files are checked out with CRLF', () => {
    const before = rentalShellCacheName(WORKER, web);
    for (const other of ['supplies.js', 'dayof.css', 'print.html']) touch(path.join(web, other));
    expect(rentalShellCacheName(WORKER, web)).toBe(before);
    for (const asset of rentalShellAssets(WORKER)) {
      const file = rentalAssetFile(web, asset);
      writeFileSync(file, readFileSync(file, 'latin1').replaceAll('\n', '\r\n'), 'latin1');
    }
    expect(rentalShellCacheName(WORKER.replaceAll('\n', '\r\n'), web)).toBe(before);
  });

  it('stops when a kept file is missing, or the kept list names something that is not the rental screen', () => {
    rmSync(path.join(web, 'nav.js'));
    expect(() => rentalShellCacheName(WORKER, web)).toThrow();
    expect(() => rentalShellAssets(WORKER.replace("'/rental/nav.js'", "'/rental/../secret.js'"))).toThrow();
    expect(() => rentalShellAssets(WORKER.replace("'/rental/nav.js'", "'/assets/nav.js'"))).toThrow();
    expect(() => rentalShellAssets(WORKER.replace('const ASSETS = [', 'const KEPT = ['))).toThrow();
  });
});

describe('writing the name into the worker', () => {
  it('changes the CACHE line only, keeping a CRLF line end', () => {
    const name = `${RENTAL_SHELL_PREFIX}0123456789abcdef`;
    const named = withRentalShellCacheName(WORKER, name);
    expect(named).toBe(WORKER.replace(`const CACHE = '${RENTAL_SHELL_SOURCE_NAME}';`, `const CACHE = '${name}';`));
    const crlf = WORKER.replaceAll('\n', '\r\n');
    expect(withRentalShellCacheName(crlf, name)).toBe(named.replaceAll('\n', '\r\n'));
  });

  it('refuses a worker with no CACHE line or two, and a name of another shape', () => {
    const name = `${RENTAL_SHELL_PREFIX}0123456789abcdef`;
    expect(() => withRentalShellCacheName(WORKER.replace('const CACHE = ', 'const KEPT = '), name)).toThrow();
    expect(() => withRentalShellCacheName(`${WORKER}\nconst CACHE = 'iyakusai-rental-shell-x';\n`, name)).toThrow();
    expect(() => withRentalShellCacheName(WORKER, 'someone-else-0123')).toThrow();
    expect(() => withRentalShellCacheName(WORKER, `${RENTAL_SHELL_PREFIX}x'; alert(1); '`)).toThrow();
  });

  it('the build step names the built copy once, and refuses a copy that is not the source or a source with a name of its own', () => {
    const out = path.join(dir, 'client');
    mkdirSync(out);
    const source = path.join(dir, 'pwa-sw.js');
    writeFileSync(source, WORKER);
    const built = path.join(out, 'sw.js');
    writeFileSync(built, WORKER);
    const name = stampRentalShellCacheName({ builtWorker: built, sourceWorker: source, webDir: web });
    expect(name).toBe(rentalShellCacheName(WORKER, web));
    expect(readFileSync(built, 'utf8')).toBe(withRentalShellCacheName(WORKER, name));
    // A second run finds a copy that is no longer the source's.
    expect(() => stampRentalShellCacheName({ builtWorker: built, sourceWorker: source, webDir: web })).toThrow();
    // A name given by hand in the source is not shipped.
    const byHand = WORKER.replace(RENTAL_SHELL_SOURCE_NAME, `${RENTAL_SHELL_PREFIX}20261212-v39-by-hand`);
    writeFileSync(source, byHand);
    writeFileSync(built, byHand);
    expect(() => stampRentalShellCacheName({ builtWorker: built, sourceWorker: source, webDir: web })).toThrow();
    expect(readFileSync(built, 'utf8')).toBe(byHand);
  });
});
