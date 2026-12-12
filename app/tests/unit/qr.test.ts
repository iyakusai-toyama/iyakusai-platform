import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeQr, qrPath } from '../../src/shared/qr.js';

// The QR code of the authenticator app's setup (2026-12-12), read back with the jsQR the rental pages ship.

// The vendored file is a CommonJS bundle in an ES module package: run it with its own module object.
const bundle = { exports: {} as unknown };
new Function('module', 'exports', readFileSync(new URL('../../src/rental-web/vendor/jsQR.js', import.meta.url), 'utf8'))(bundle, bundle.exports);
const jsQR = bundle.exports as (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;

function read(text: string): string | null {
  const code = encodeQr(text);
  const scale = 4;
  const border = 4;
  const width = (code.size + border * 2) * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  code.modules.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const at = (((y + border) * scale + dy) * width + (x + border) * scale + dx) * 4;
          pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
        }
      }
    }),
  );
  return jsQR(pixels, width, width)?.data ?? null;
}

describe('QR codes', () => {
  it('read back as the same text, small to large (versions 1 to 20)', () => {
    for (const length of [1, 10, 14, 20, 40, 60, 84, 100, 150, 200, 250, 300, 400, 500, 600]) {
      const text = Array.from({ length }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789'[(i * 7) % 36]).join('');
      expect(read(text), `length ${length}`).toBe(text);
    }
  });

  it('carries an otpauth URI with a Japanese issuer', () => {
    const uri = `otpauth://totp/${encodeURIComponent('医薬祭 統合システム')}:21110002?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=${encodeURIComponent('医薬祭 統合システム')}&algorithm=SHA1&digits=6&period=30`;
    expect(read(uri)).toBe(uri);
    expect(read('日本語の文字も読める')).toBe('日本語の文字も読める');
  });

  it('draws a path inside the quiet zone and refuses text beyond version 20', () => {
    const code = encodeQr('x');
    expect(code.size).toBe(21);
    expect(qrPath(code)).toMatch(/^M4,4h1v1h-1z/);
    expect(() => encodeQr('x'.repeat(700))).toThrow();
  });
});
