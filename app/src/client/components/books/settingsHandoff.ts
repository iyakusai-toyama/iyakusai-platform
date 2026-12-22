// 分析・レポート is read only (2026-12-21, the chair): its 予算と実績 links to 会計設定 › 予算, where the budget is now
// set. Through sessionStorage, as 未収・未払's invoices open in 請求管理 (payments/invoiceHandoff.ts): the link keeps the
// part of 会計設定 to open, 会計設定 opens it when it is next shown and then forgets it (read in the state's first value,
// cleared after the first paint, so that a second call of the first value in development still reads it).

const KEY = 'books-settings-cat';

/** Open 会計設定 at this part the next time it is shown. */
export function openSettingsAt(cat: string): void {
  try {
    sessionStorage.setItem(KEY, cat);
  } catch {
    // a private window: 会計設定 opens at its first part, nothing else changes
  }
}

/** The part asked for, or null (left in place: clearSettingsHandoff forgets it). */
export function readSettingsCat(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function clearSettingsHandoff(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing kept
  }
}
