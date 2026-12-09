import { useSyncExternalStore } from 'react';

// The colour theme (2026-10-28): 若葉 (the default), light or dark, or follow the device (light or
// dark). Kept only in this browser; reading or writing may fail (private windows, blocked storage), and
// the page then shows 若葉. This sets data-theme on <html>; styles.css does the rest.
// 2026-12-10: three easier-on-the-eyes choices — ライト（やわらか） (ライト's colours without the white glare),
// 生成り (warm, less blue) and ダーク（やわらか） (a lighter, lower-contrast dark).
const THEME_KEY = 'iyakusai.theme';

export type ThemeChoice = 'wakaba' | 'light' | 'light-soft' | 'kinari' | 'dark-soft' | 'dark' | 'system';

/** The choices in the order the header's menu and 設定 › 画面の色 list them: bright to dark, then the device. */
export const THEME_LABELS: Record<ThemeChoice, string> = {
  wakaba: '若葉',
  light: 'ライト',
  'light-soft': 'ライト（やわらか）',
  kinari: '生成り',
  'dark-soft': 'ダーク（やわらか）',
  dark: 'ダーク',
  system: '端末の設定に合わせる',
};

/** One line under each choice, so a member can tell them apart before trying them. */
export const THEME_NOTES: Record<ThemeChoice, string> = {
  wakaba: '緑の明るい画面（はじめの設定）',
  light: '紺と青の明るい画面',
  'light-soft': 'ライトの色のまま、白のまぶしさを抑えた画面',
  kinari: '青みを抑えた温かい色。夜や長い作業に',
  'dark-soft': 'ダークより明るい灰色で、文字との差を抑えた画面',
  dark: '暗い画面',
  system: '端末が明るい設定ならライト、暗い設定ならダーク',
};

export const THEME_CHOICES = Object.keys(THEME_LABELS) as ThemeChoice[];

// The header's colour in each theme, for the phone's status bar (index.html starts with 若葉).
const HEADER_COLOR: Record<Exclude<ThemeChoice, 'system'>, string> = {
  wakaba: '#2e5e2a',
  light: '#163960',
  'light-soft': '#1f4068',
  kinari: '#4a3b2c',
  'dark-soft': '#18222e',
  dark: '#0b1826',
};

const isChoice = (value: string | null): value is ThemeChoice => value !== null && Object.hasOwn(THEME_LABELS, value);

export function storedTheme(): ThemeChoice {
  try {
    const theme = localStorage.getItem(THEME_KEY);
    return isChoice(theme) ? theme : 'wakaba';
  } catch {
    return 'wakaba';
  }
}

// The header and 設定 both show the choice; a change in one redraws the other.
const listeners = new Set<() => void>();
let current: ThemeChoice = 'wakaba';

export function storeTheme(theme: ThemeChoice): void {
  try {
    if (theme === 'wakaba') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Not kept; it lasts until the page is reloaded.
  }
  applyTheme(theme);
}

export function useTheme(): ThemeChoice {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}

const darkQuery = (): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null);

export function applyTheme(theme: ThemeChoice = storedTheme()): void {
  current = theme;
  document.documentElement.setAttribute('data-theme', theme);
  const shown = theme === 'system' ? (darkQuery()?.matches === true ? 'dark' : 'light') : theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', HEADER_COLOR[shown]);
  for (const listener of listeners) listener();
}

/** Apply the stored choice before the first render and keep the status bar in step with the device. */
export function startTheme(): void {
  applyTheme();
  darkQuery()?.addEventListener('change', () => {
    if (current === 'system') applyTheme('system');
  });
}
