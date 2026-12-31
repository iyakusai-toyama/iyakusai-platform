/**
 * What a field says while more is typed or pasted than the server takes; null within the limit. Used in place of
 * `maxLength`, which drops the end of a pasted text without a word.
 */
export const overLimit = (label: string, value: string, max: number): string | null =>
  value.length > max ? `${label}は ${max.toLocaleString('ja-JP')} 文字までです（いま ${value.length.toLocaleString('ja-JP')} 文字）。` : null;
