import { describe, expect, it } from 'vitest';
import { MALICIOUS_HTML } from '../../src/server/connector/fixtures.js';
import { htmlToText, sanitizeMailHtml } from '../../src/server/domain/sanitize.js';

describe('sanitizeMailHtml', () => {
  const { html, blockedRemoteResources } = sanitizeMailHtml(MALICIOUS_HTML);

  it('removes scripts, event handlers, forms, frames, embeds and styles', () => {
    expect(html).not.toMatch(/<script|<style|<form|<input|<button|<iframe|<object|<embed|<svg|<video|<meta|<base|<link/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/__smmXss/);
    expect(html).not.toMatch(/style=/i);
  });

  it('leaves no attribute that could load a resource or navigate', () => {
    expect(html).not.toMatch(/\s(src|srcset|href|background|poster|action|formaction|xlink:href)\s*=/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html).not.toMatch(/javascript:/i);
  });

  it('turns links into inert text spans and images into placeholders', () => {
    expect(html).toContain('<span class="mail-link" data-href="https://phishing.example/login">ここをクリック</span>');
    expect(html).toContain('data-href="（安全でないリンク先を除去）"');
    expect(html).toContain('<span class="blocked-image"></span>');
    expect(blockedRemoteResources).toBeGreaterThanOrEqual(8);
  });

  it('keeps benign structure and text', () => {
    expect(html).toContain('<h2>危険な HTML を含む合成メールです</h2>');
    expect(html).toContain('背景画像付き要素');
  });

  it('drops attacker-supplied classes and data attributes outside the allowlist', () => {
    const out = sanitizeMailHtml('<span class="evil mail-link" id="x" data-x="1">t</span><p class="a">p</p>').html;
    expect(out).toBe('<span class="mail-link">t</span><p>p</p>');
  });
});

describe('htmlToText', () => {
  it('provides a plain-text path without script or style content', () => {
    const text = htmlToText(MALICIOUS_HTML);
    expect(text).toContain('危険な HTML を含む合成メールです');
    expect(text).toContain('ここをクリック');
    expect(text).not.toMatch(/__smmXss|tracker\.example|<script/);
  });

  it('starts a new line after the tags that end one, and leaves no spaces at the end of a line', () => {
    expect(htmlToText('<p>一行目 \t</p><P class="a">二行目</P >三行目<br/>四行目<br class="b">五行目')).toBe('一行目\n二行目\n三行目\n四行目\n五行目');
    expect(htmlToText('<ul><li>a</li><li>b</li></ul><table><tr><td>c</td></tr><tr><td>d</td></tr></table><h2>e</h2>f')).toBe('a\nb\nc\nd\ne\nf');
    expect(htmlToText('a  b \n\n\n\nc <br')).toBe('a  b\n\nc');
    expect(htmlToText('<brand>x</brand><pre>y</pre>')).toBe('xy');
  });
});

describe('the time a long message takes', () => {
  // In proportion to its length, whatever it is made of.
  const size = 1_000_000;
  const long = (part: string) => part.repeat(size / part.length);
  it.each([
    ['tags that never close', long('<br ')],
    ['ends of tags that never close', long('</li')],
    ['one long run of spaces', `a${long(' ')}b`],
    ['one long run of tabs', `a${long('\t')}b`],
    ['elements inside elements', long('<div>')],
    ['tables inside tables', long('<table><tr><td>')],
  ])('%s', (_name, html) => {
    const start = performance.now();
    htmlToText(html);
    sanitizeMailHtml(html);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('counts the blocked images as before up to a depth no real mail has', () => {
    const nested = (depth: number) => `${'<div>'.repeat(depth)}<img src="https://tracker.example/a.png">${'</div>'.repeat(depth)}`;
    expect(sanitizeMailHtml(nested(900)).blockedRemoteResources).toBe(1);
    expect(sanitizeMailHtml(`${nested(900)}${nested(900)}`).blockedRemoteResources).toBe(2);
  });
});
