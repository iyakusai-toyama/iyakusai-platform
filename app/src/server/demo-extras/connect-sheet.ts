import { spreadsheetIdOf } from '../../shared/books-master.js';
import type { SheetReadRequest, SheetReadResponse, TableRow } from '../../shared/connect.js';
import type { SheetSource } from '../connect/sheet-source.js';
import { DomainError } from '../domain/types.js';

// デモの全データの「シートから選ぶ」（2026-12-31、server/connect/）: どのスプレッドシートの URL を入れても、下の合成の表を
// 返す。Google には接続しない。団体・人・アドレスはすべて架空（予約ドメインだけ）。1 つ目の表はメール向けで、アドレスの無い
// 行・空欄の列・同じ行に 2 つのアドレスを含む。2 つ目は公式LINE 向けで、会話と名前が一致しない行を含む。

const EXHIBITORS = [
  ['出展団体一覧（デモ）'],
  ['団体名', '代表者', 'メールアドレス', 'ブース番号', '搬入時刻', '備考'],
  ['合成研究会「サンプル」', '見本 五月', 'sample-lab@club.example', 'A-1', '8:30', ''],
  ['合成同好会「デモ」', '試験 六花', 'demo-club@club.example', 'A-2', '8:45', '机を 1 台追加'],
  ['合成音楽部（例）', '例示 奏', 'music@club.example、music-sub@club.example', 'B-1', '9:00', ''],
  ['合成写真部（例）', '見本 光', 'photo@club.example', 'B-2', '', '搬入時刻は確認中'],
  ['合成手芸部（例）', '試験 糸', '', 'C-1', '9:15', 'アドレス待ち'],
  ['合成茶道部（例）', '架空 抹茶', 'tea@club.example', 'C-2', '9:30', ''],
];

const LINE_PEOPLE = [
  ['お名前', '時間帯', '持ち物'],
  ['出展者サンプルF3', '9:00〜10:00', '軍手'],
  ['来場予定者サンプルF1', '10:00〜11:00', '筆記用具'],
  ['来場予定者サンプルF2', '10:00〜11:00', ''],
  ['サンプルF5', '11:00〜12:00', '筆記用具'],
  ['名簿だけの参加者', '11:00〜12:00', '筆記用具'],
];

const rowsOf = (table: string[][]): TableRow[] => table.map((cells, i) => ({ line: i + 1, cells }));
const TABS = [
  { id: 0, title: '出展団体', rows: rowsOf(EXHIBITORS) },
  { id: 1, title: '公式LINE の連絡先', rows: rowsOf(LINE_PEOPLE) },
];

export class DemoSheetSource implements SheetSource {
  readonly account = 'iyakusai-demo-sheets@demo-project.iam.gserviceaccount.com';

  async read(request: SheetReadRequest): Promise<SheetReadResponse> {
    if (!spreadsheetIdOf(request.url)) throw new DomainError('validation', 'Google スプレッドシートの URL を貼り付けてください（https://docs.google.com/spreadsheets/d/ で始まるもの）。', { field: 'url' });
    const tab = TABS.find((t) => t.id === (request.tab ?? 0)) ?? TABS[0]!;
    return { title: '連絡先の一覧（デモ）', tabs: TABS.map(({ id, title }) => ({ id, title })), tab: { id: tab.id, title: tab.title }, rows: structuredClone(tab.rows) };
  }
}
