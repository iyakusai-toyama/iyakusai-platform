import { describe, expect, it } from 'vitest';
import { findParts } from '../../src/client/components/settingsSearch.js';
import type { NavPart, SettingsGroup } from '../../src/client/components/settingsSections.js';

// The search of the settings' list (2027-01-01): names first, then a group's name, then the text of the ? beside a part.

const parts: NavPart[] = [
  { key: 'account', group: 'self', label: 'アカウント', help: 'ログイン ID とパスワードを変えます。' },
  { key: 'mfa', group: 'self', label: '2段階認証', help: 'ログインのときに、もう 1 つ確かめます。' },
  { key: 'mail', group: 'grants', label: 'メールの権限', help: '受信箱ごとに決めます。' },
  { key: 'names', group: 'members', label: '委員の氏名' },
  { key: 'login', group: 'members', label: 'ログインの記録', help: '成功と失敗を見ます。' },
  { key: 'claude', group: 'system', label: 'Bot の AI（Claude）', help: 'トークンを入れ替えます。' },
];
const GROUP: Record<SettingsGroup, string> = { self: '自分の設定', grants: '権限', members: '委員とログイン', ops: '運営と連携', system: 'システム' };
const find = (query: string) => {
  const found = findParts(parts, query, (group) => GROUP[group]);
  return found && { byName: found.byName.map((p) => p.key), byHelp: found.byHelp.map((p) => p.key), count: found.count };
};

describe('findParts', () => {
  it('is off with nothing typed', () => {
    expect(find('')).toBeNull();
    expect(find(' 　')).toBeNull(); // spaces only, a full-width one too
  });

  it('puts the parts so named first and those whose text has the words after, in the order of the list', () => {
    expect(find('ログイン')).toEqual({ byName: ['login'], byHelp: ['account', 'mfa'], count: 3 });
  });

  it('reads hiragana, half-width kana, full-width letters and capitals as the same', () => {
    for (const query of ['めーる', 'メール', 'ﾒｰﾙ']) expect(find(query)?.byName, query).toEqual(['mail']);
    for (const query of ['claude', 'CLAUDE', 'Ｃｌａｕｄｅ', 'bot ai']) expect(find(query)?.byName, query).toEqual(['claude']);
  });

  it('asks for every word', () => {
    expect(find('ログイン 記録')?.byName).toEqual(['login']);
    expect(find('ログイン　記録')?.byName).toEqual(['login']);
    expect(find('ログイン 受信箱')).toEqual({ byName: [], byHelp: [], count: 0 });
  });

  it('knows other names of a part', () => {
    expect(find('二段階')?.byName).toEqual(['mfa']);
    expect(find('名簿')?.byName).toEqual(['names']);
  });

  it('opens a group by its name only when no part is so named', () => {
    expect(find('自分の設定')?.byName).toEqual(['account', 'mfa']);
    expect(find('権限')?.byName).toEqual(['mail']); // its own name, the group's too
  });

  it('finds nothing for words that are nowhere', () => {
    expect(find('ほげ')).toEqual({ byName: [], byHelp: [], count: 0 });
  });
});
