import { describe, expect, it } from 'vitest';
import { addressesIn, appendRecipients, labelCounts, removeRecipients, sortLabelCounts, withAllLabels } from '../../src/shared/recipientLabels.js';

// Picking recipients by label (2026-12-06): synthetic names and reserved .example addresses only.

describe('labels of the people', () => {
  const people = [
    { id: 'a', labels: ['飲食', '合成サークル'] },
    { id: 'b', labels: ['飲食'] },
    { id: 'c', labels: ['展示', '合成サークル'] },
    { id: 'd', labels: [] },
    { id: 'e' },
  ];

  it('counts each label once per person, the exhibit categories first in their order, then the most used', () => {
    expect(labelCounts(people)).toEqual([
      { label: '飲食', count: 2 },
      { label: '展示', count: 1 },
      { label: '合成サークル', count: 2 },
    ]);
    expect(labelCounts([{ labels: ['飲食', '飲食'] }])).toEqual([{ label: '飲食', count: 1 }]);
    expect(sortLabelCounts([{ label: 'B', count: 1 }, { label: 'A', count: 1 }, { label: 'C', count: 3 }, { label: 'ステージ', count: 1 }]).map((l) => l.label)).toEqual(['ステージ', 'C', 'A', 'B']);
  });

  it('takes the people with every chosen label, and nobody when none is chosen', () => {
    expect(withAllLabels(people, ['飲食']).map((p) => p.id)).toEqual(['a', 'b']);
    expect(withAllLabels(people, ['飲食', '合成サークル']).map((p) => p.id)).toEqual(['a']);
    expect(withAllLabels(people, ['飲食', '展示'])).toEqual([]);
    expect(withAllLabels(people, [])).toEqual([]);
  });
});

describe('the mail fields', () => {
  it('reads the addresses typed in any field, in lower case, and skips what is not an address', () => {
    expect([...addressesIn('合成 一郎 <Ichiro@Partner.example>, 書きかけ', '', 'b@shop.example\nc@shop.example')]).toEqual(['ichiro@partner.example', 'b@shop.example', 'c@shop.example']);
  });

  it('writes the picked people at the end of a field, after what was typed', () => {
    const add = [
      { name: '合成 一郎', address: 'ichiro@partner.example' },
      { name: '', address: 'b@shop.example' },
      { name: '株式会社合成, 営業', address: 'c@shop.example' },
    ];
    expect(appendRecipients('', add)).toBe('合成 一郎 <ichiro@partner.example>, b@shop.example, "株式会社合成, 営業" <c@shop.example>');
    expect(appendRecipients('a@shop.example, ', add.slice(1, 2))).toBe('a@shop.example, b@shop.example');
    expect(appendRecipients('a@shop.example', [])).toBe('a@shop.example');
  });

  it('takes back only the addresses it put in; the rest stays, even what is not an address', () => {
    const text = '合成 一郎 <ichiro@partner.example>, 書きかけ, B@shop.example, "株式会社合成, 営業" <c@shop.example>';
    expect(removeRecipients(text, new Set(['b@shop.example', 'c@shop.example']))).toBe('合成 一郎 <ichiro@partner.example>, 書きかけ');
    expect(removeRecipients('b@shop.example', new Set(['b@shop.example']))).toBe('');
  });
});
