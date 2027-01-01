import type { NavPart, SettingsGroup } from './SettingsNav';
import type { SettingsSection } from './settingsSections';

/**
 * The search of the settings' list (2027-01-01), for the parts in closed groups. Names first; a part whose text (the
 * ? beside it) has the words comes after, under a heading of its own, so it is clear why it is there.
 */

/** Other names a part is looked for by: its name before a change, and words neither its name nor its text has. */
const OTHER_NAMES: Partial<Record<SettingsSection, string>> = {
  account: '学籍番号 パスワードの変更',
  mfa: '二段階認証 2要素認証 パスキー',
  mcp: 'MCP Claude ChatGPT コネクタ',
  card: 'カードログイン',
  notifications: 'プッシュ通知',
  theme: 'テーマ ダークモード',
  availability: '空き具合 Google カレンダー',
  connect: 'GAS スプレッドシート API キー',
  managers: '管理者 マスター管理者',
  siteroles: 'ホームページ WGE WebGenEngine',
  features: '使う機能 物品貸出の停止',
  assignments: '役職 所属',
  names: '名前 名簿',
  mfaadmin: '二段階認証 リセット',
  oidc: 'OIDC SSO WGE WebGenEngine',
  login: 'ログイン履歴',
  system: 'CPU メモリ ディスク',
  watch: '監視 契約 ドメイン 証明書',
  update: 'アップデート バージョン',
  claude: 'AI トークン',
  bank: 'GMOあおぞらネット銀行 口座',
  rollover: '引き継ぎ 代替わり',
};

/** One spelling for what a person may type: full and half width, capitals, hiragana for katakana (before the IME converts). */
function plain(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

export interface Found {
  /** Every word is in the part's name or another name of it; with no such part, the parts of a group so named. */
  byName: NavPart[];
  /** The rest whose text has every word. */
  byHelp: NavPart[];
  count: number;
}

/** What the words find, in the order of the list; null with nothing typed. */
export function findParts(parts: readonly NavPart[], query: string, groupName: (group: SettingsGroup) => string): Found | null {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const has = (text: string) => {
    const where = plain(text);
    return words.every((word) => where.includes(word));
  };
  const named = parts.filter((p) => has(`${p.label} ${OTHER_NAMES[p.key] ?? ''}`));
  const byName = named.length > 0 ? named : parts.filter((p) => has(groupName(p.group)));
  const byHelp = parts.filter((p) => !byName.includes(p) && has(`${p.label} ${p.help ?? ''}`));
  return { byName, byHelp, count: byName.length + byHelp.length };
}
