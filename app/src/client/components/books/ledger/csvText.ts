// The CSV files of 会計's screens (帳簿 2026-12-11; 出納帳・仕訳帳・総勘定元帳 2026-12-12): UTF-8 with a BOM and CRLF,
// every cell in quotes, as the other CSV files of the app. A cell that a spreadsheet would run (=, +, -, @ first) is
// kept as text. No import here, so that the tests read the files' text without the screens.

export type CsvValue = string | number | null;

const cell = (value: CsvValue): string => {
  const text = value === null ? '' : String(value);
  const safe = typeof value === 'string' && /^[=+\-@\t\r＝＋－＠]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};

/** A CSV file's text: the header, then the rows. */
export function csvText(head: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  return '\ufeff' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
