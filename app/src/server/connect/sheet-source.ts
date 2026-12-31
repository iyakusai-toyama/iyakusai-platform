import { spreadsheetIdOf } from '../../shared/books-master.js';
import { TABLE_COLUMNS_MAX, TABLE_ROWS_MAX, type SheetReadRequest, type SheetReadResponse, type TableRow } from '../../shared/connect.js';
import { READONLY_SCOPE, SheetsClient, SheetsError, type SheetsFailure } from '../books/sheets.js';
import { DomainError } from '../domain/types.js';
import type { ServiceAccountKey } from '../google/service-account.js';

// Reading a tab of a spreadsheet members shared with the app's reading account (2026-12-31, config.ts). The cells come
// as the sheet shows them (dates and amounts in their format). Nothing of the sheet is kept or logged here: the rows go
// to the screen, and a batch keeps the columns its texts use. The account reads only what was shared with it, and
// whoever may send from the mailbox or the official LINE can read that by its address, which the screen says.

export interface SheetSource {
  /** The address to share a spreadsheet with. */
  readonly account: string;
  read(request: SheetReadRequest): Promise<SheetReadResponse>;
}

const TIMEOUT_MS = 30_000;
const MAX_BODY = 20_000_000;

const refuse = (message: string) => new DomainError('validation', message, { field: 'url' });

function failureText(failure: SheetsFailure, account: string): string {
  switch (failure) {
    case 'forbidden':
      return `このシートを読み取る権限がありません。スプレッドシートの［共有］で ${account} を「閲覧者」に追加してから、もう一度読み込んでください。`;
    case 'not_found':
      return 'スプレッドシートが見つかりません。URL が正しいか、削除されていないかを確認してください。';
    case 'not_a_sheet':
      return 'Excel などのファイルは、そのままでは読み取れません。スプレッドシートの［ファイル］›［Google スプレッドシートとして保存］で保存した方の URL を使うか、表をコピーして貼り付けてください。';
    case 'too_large':
      return 'シートが大きすぎて読み取れませんでした。使う行と列だけのシートに分けるか、表をコピーして貼り付けてください。';
    case 'rate_limited':
      return 'Google の回数の上限に達しました。1〜2 分待ってから、もう一度読み込んでください。';
    case 'credential':
    case 'token':
      return 'シートの読み取り用の鍵を Google が受け付けませんでした。システム課に連絡してください。表をコピーして貼り付ければ、このまま続けられます。';
    case 'server':
    case 'network':
    case 'timeout':
      return 'Google に接続できませんでした。少し待ってから、もう一度読み込んでください。';
    default:
      return 'シートを読み取れませんでした。少し待ってからもう一度読み込むか、表をコピーして貼り付けてください。';
  }
}

interface SheetProperties {
  sheetId?: unknown;
  title?: unknown;
  hidden?: unknown;
  sheetType?: unknown;
  gridProperties?: { rowCount?: unknown; columnCount?: unknown };
}

/** The tab a spreadsheet's address names (#gid=… or ?gid=…), or null. */
export function gidOf(url: string): number | null {
  const m = /[#?&]gid=(\d{1,12})(?:$|[&#])/.exec(url.trim());
  return m ? Number(m[1]) : null;
}

const letters = (index: number): string => (index < 26 ? '' : letters(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26));

export class GoogleSheetSource implements SheetSource {
  readonly account: string;
  private readonly client: SheetsClient;

  constructor(key: ServiceAccountKey, fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
    this.account = key.clientEmail;
    this.client = new SheetsClient(key, fetchImpl, now, { scope: READONLY_SCOPE, maxBody: MAX_BODY });
  }

  async read(request: SheetReadRequest): Promise<SheetReadResponse> {
    const id = spreadsheetIdOf(request.url);
    if (!id) throw refuse('Google スプレッドシートの URL を貼り付けてください（https://docs.google.com/spreadsheets/d/ で始まるもの）。');
    try {
      const fields = encodeURIComponent('properties.title,sheets.properties(sheetId,title,index,hidden,sheetType,gridProperties(rowCount,columnCount))');
      const meta = (await this.client.api(id, 'GET', `?fields=${fields}`, undefined, TIMEOUT_MS)) as { properties?: { title?: unknown }; sheets?: { properties?: SheetProperties }[] };
      const tabs = (meta.sheets ?? []).flatMap(({ properties: p }) =>
        p && typeof p.sheetId === 'number' && typeof p.title === 'string' && p.hidden !== true && (p.sheetType ?? 'GRID') === 'GRID'
          ? [{ id: p.sheetId, title: p.title, rows: Number(p.gridProperties?.rowCount) || 0, columns: Number(p.gridProperties?.columnCount) || 0 }]
          : [],
      );
      const wanted = request.tab ?? gidOf(request.url);
      const tab = tabs.find((t) => t.id === wanted) ?? (request.tab === undefined ? tabs[0] : undefined);
      if (!tab) throw refuse(tabs.length === 0 ? '読み取れるシート（タブ）がありません。非表示のシートは読み取りません。' : '選んだシート（タブ）が見つかりません。もう一度読み込んでください。');
      // One row and one column more than are taken, to tell a longer table from one that just fits.
      const lastRow = Math.min(tab.rows, TABLE_ROWS_MAX + 2);
      const lastColumn = letters(Math.min(tab.columns, TABLE_COLUMNS_MAX + 1) - 1);
      const range = encodeURIComponent(`'${tab.title.replace(/'/g, "''")}'!A1:${lastColumn}${lastRow}`);
      const out = lastRow < 1 || tab.columns < 1 ? {} : ((await this.client.api(id, 'GET', `/values/${range}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`, undefined, TIMEOUT_MS)) as { values?: unknown });
      const values = Array.isArray(out.values) ? (out.values as unknown[]) : [];
      const rows: TableRow[] = values.map((r, i) => ({ line: i + 1, cells: Array.isArray(r) ? r.map((c) => (c === null || c === undefined ? '' : String(c)).trim()) : [] })).filter((r) => r.cells.some((c) => c !== ''));
      if (values.length > TABLE_ROWS_MAX + 1) throw refuse(`一度に読めるのは ${TABLE_ROWS_MAX.toLocaleString('ja-JP')} 行までです。シートを分けるか、使う行だけをコピーして貼り付けてください。`);
      if (rows.some((r) => r.cells.length > TABLE_COLUMNS_MAX)) throw refuse(`一度に読めるのは ${TABLE_COLUMNS_MAX} 列までです。使う列だけのシートを作るか、使う列だけをコピーして貼り付けてください。`);
      return { title: typeof meta.properties?.title === 'string' ? meta.properties.title : '', tabs: tabs.map((t) => ({ id: t.id, title: t.title })), tab: { id: tab.id, title: tab.title }, rows };
    } catch (err) {
      if (err instanceof SheetsError) throw refuse(failureText(err.failure, this.account));
      throw err;
    }
  }
}
