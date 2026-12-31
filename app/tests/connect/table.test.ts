import { describe, expect, it } from 'vitest';
import { addressesOfCell, columnLetter, columnNames, guessColumns, guessHeader, leftPlaces, matchLinePeople, mergedColumns, mergeText, parsePastedTable, tablePeople } from '../../src/shared/connect.js';

// Reading a table and writing a row into a text (2026-12-31). Synthetic names and addresses (.example) only.

describe('a pasted table', () => {
  it('reads tabs as a spreadsheet copies them, with a line break inside a quoted cell, and CSV', () => {
    const rows = parsePastedTable('団体名\tアドレス\t備考\r\n合成商店\ta@partner.example\t"1 行目\n2 行目"\r\n\r\n合成薬局\tb@partner.example\t\r\n');
    expect(rows.map((r) => r.cells)).toEqual([['団体名', 'アドレス', '備考'], ['合成商店', 'a@partner.example', '1 行目\n2 行目'], ['合成薬局', 'b@partner.example', '']]);
    expect(rows[2]!.line).toBeGreaterThan(rows[1]!.line);
    expect(parsePastedTable('名前,アドレス\n"合成, 太郎",c@partner.example').map((r) => r.cells)).toEqual([['名前', 'アドレス'], ['合成, 太郎', 'c@partner.example']]);
  });

  it('says how many rows there are when there are too many, and cuts none', () => {
    const many = Array.from({ length: 5002 }, (_, i) => `合成${i}\t${i}@partner.example`).join('\n');
    expect(() => parsePastedTable(many)).toThrow(/5,000 行まで.*5,002 行/);
    expect(parsePastedTable(many.split('\n').slice(0, 5001).join('\n'))).toHaveLength(5001);
  });
});

describe('the columns', () => {
  it('names a column by its header, by its letter without one, and tells repeated ones apart', () => {
    expect([columnLetter(0), columnLetter(25), columnLetter(26), columnLetter(701), columnLetter(702)]).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
    expect(columnNames(['団体名', '', '担当\n者', '団体名', '{枠}'], 6)).toEqual(['団体名', 'B列', '担当 者', '団体名 (2)', '枠', 'F列']);
    expect(columnNames(null, 2)).toEqual(['A列', 'B列']);
  });

  it('finds the header under a title and a note, and none when the first row is a recipient', () => {
    const rows = parsePastedTable('出展団体一覧（合成）\n※ 2026 年版\n団体名\tメールアドレス\tブース\n合成商店\ta@partner.example\tA-1');
    expect(guessHeader(rows)).toBe(2);
    expect(guessColumns(rows, 2)).toEqual({ address: 1, name: 0 });
    const bare = parsePastedTable('合成商店\ta@partner.example\n合成薬局\tb@partner.example');
    expect(guessHeader(bare)).toBeNull();
    expect(guessColumns(bare, null)).toEqual({ address: 1, name: 0 });
  });

  it('takes the column with addresses in it, not the one called so', () => {
    const rows = parsePastedTable('No\tメール送信\tお名前\t連絡先\n1\t済\t合成 太郎\ta@partner.example\n2\t未\t合成 花子\tb@partner.example');
    expect(guessColumns(rows, 0)).toEqual({ address: 3, name: 2 });
  });

  it('reads a list without addresses (for the official LINE)', () => {
    const rows = parsePastedTable('団体名\t時間帯\n合成商店\t9:00');
    expect(guessHeader(rows)).toBe(0);
    expect(guessColumns(rows, 0)).toEqual({ address: null, name: 0 });
    // Someone the official LINE knows is no header: they would get nothing.
    const known = (cell: string) => cell === '合成商店';
    expect(guessHeader(rows, known)).toBe(0);
    expect(guessHeader(parsePastedTable('合成商店\t9:00\n合成薬局\t10:00'), known)).toBeNull();
    expect(guessHeader(parsePastedTable('シフト表（合成）\nお名前\t時間帯\t持ち物\n合成商店\t9:00\t\n合成薬局\t10:00\t軍手'), known)).toBe(1);
  });

  it('takes a header with a gap in it, and not a fuller row below', () => {
    expect(guessHeader(parsePastedTable('団体名\t\tブース\n合成商店\t大学通り\tA-1\n合成薬局\t駅前\tA-2'))).toBe(0);
  });
});

describe('the rows as people', () => {
  it('takes several addresses in one cell, and one among other words', () => {
    expect(addressesOfCell('a@partner.example、b@partner.example')).toEqual([{ name: '', address: 'a@partner.example' }, { name: '', address: 'b@partner.example' }]);
    expect(addressesOfCell('合成 太郎 <a@partner.example>')).toEqual([{ name: '合成 太郎', address: 'a@partner.example' }]);
    expect(addressesOfCell('主: a@partner.example（担当 合成）/ 副: A@partner.example')).toEqual([{ name: '', address: 'a@partner.example' }]);
    expect(addressesOfCell('未定')).toEqual([]);
  });

  it('keeps a row without an address, and leaves a name the address line cannot carry out of it', () => {
    const rows = parsePastedTable('団体名\tアドレス\n合成会「サンプル」\ta@partner.example\n合成 <仮>\tb@partner.example\n合成商店\t\n\tc@partner.example');
    const people = tablePeople(rows, 0, { address: 1, name: 0 });
    expect(people.map((p) => [p.line, p.title, p.addresses])).toEqual([
      [2, '合成会「サンプル」', [{ name: '合成会「サンプル」', address: 'a@partner.example' }]],
      [3, '合成 <仮>', [{ name: '', address: 'b@partner.example' }]],
      [4, '合成商店', []],
      [5, 'c@partner.example', [{ name: '', address: 'c@partner.example' }]],
    ]);
  });
});

describe('a row written into the text', () => {
  const columns = ['団体名', '搬入 時刻', 'E-mail'];

  it('takes half and full width braces, spaces and letter case as people type them', () => {
    expect(mergeText('{団体名} 様\n｛搬入　時刻｝ に {ｅ-mail} へ', columns, ['合成商店', '9:00', 'x@partner.example'])).toEqual({ text: '合成商店 様\n9:00 に x@partner.example へ', empty: [], unknown: [] });
  });

  it('says which cells are empty and which names are no column, and never writes a cell a second time', () => {
    expect(mergeText('{団体名}は{搬入 時刻}、{ブース}', columns, ['合成{搬入 時刻}', '', ''])).toEqual({ text: '合成{搬入 時刻}は、{ブース}', empty: ['搬入 時刻'], unknown: ['{ブース}'] });
    // ｛…｝ that is no column is the writer's own text.
    expect(mergeText('｛注意｝{団体名}', columns, ['合成商店', '', '']).unknown).toEqual([]);
    // One brace of each width is a slip of the keyboard: it is filled in, and said when it is no column.
    expect(mergeText('{団体名｝、｛搬入 時刻}、{ブース｝', columns, ['合成商店', '9:00', ''])).toEqual({ text: '合成商店、9:00、{ブース｝', empty: [], unknown: ['{ブース｝'] });
  });

  it('puts a cell with line breaks on one line in the subject only, and keeps $ and \\ as they are', () => {
    expect(mergeText('{団体名}', columns, ['合成\n商店', '', ''], true).text).toBe('合成 商店');
    expect(mergeText('{団体名}', columns, ["$& $1 \\ '", '', '']).text).toBe("$& $1 \\ '");
  });

  it('lists the columns the texts use', () => {
    expect(mergedColumns(['{E-MAIL}', '{団体名}{団体名}{無い列}'], columns)).toEqual([0, 2]);
  });

  it('finds a place left in a mail that is not merged', () => {
    expect(leftPlaces('{団体名} 様、{団体名}と {搬入時刻}')).toEqual(['{団体名}', '{搬入時刻}']);
    expect(leftPlaces('if (x) {\n  y\n}')).toEqual([]);
    expect(leftPlaces('｛注意｝')).toEqual([]);
    expect(leftPlaces('{団体名｝ 様')).toEqual(['{団体名｝']);
  });
});

describe('a row and the official LINE conversations', () => {
  const people = [
    { conversationId: 'lc_1', title: '株式会社合成商店　合成 太郎', lineName: '太郎', labels: ['合成商店'] },
    { conversationId: 'lc_2', title: '合成 花子', lineName: '花子', labels: ['合成商店', '食品'] },
    { conversationId: 'lc_3', title: '合成薬局', lineName: null, labels: [] },
    { conversationId: 'lc_4', title: '合成薬局 本店', labels: [] },
  ];

  it('takes everyone with the name as their name, LINE name or label', () => {
    expect(matchLinePeople('株式会社 合成商店', people).exact).toEqual(['lc_1', 'lc_2']);
    expect(matchLinePeople('㈱合成商店', people).exact).toEqual(['lc_1', 'lc_2']);
    expect(matchLinePeople('花子', people).exact).toEqual(['lc_2']);
  });

  it('only offers a name that contains the other', () => {
    expect(matchLinePeople('合成薬局', people)).toEqual({ exact: ['lc_3'], near: ['lc_4'] });
    expect(matchLinePeople('', people)).toEqual({ exact: [], near: [] });
    expect(matchLinePeople('無い団体', people)).toEqual({ exact: [], near: [] });
  });
});
