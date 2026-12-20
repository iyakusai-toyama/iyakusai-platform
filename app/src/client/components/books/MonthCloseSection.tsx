import type { BooksMe } from '../../../shared/books';
import type { BooksSection, BooksSectionDef } from './BooksView';
import { MonthCloseBlock } from './MonthCloseBlock';
import { BooksPageHeader } from './ui/BooksPageHeader';

const HELP = [
  'まだ締めていない最初の月から、選んだ月までをまとめて締めます。「残りあり」の項目をすべて片付けると締められます。',
  '締めた月は「役員会に出す 1 枚」をそのまま印刷できます。最後に締めた分だけ、理由を書いて解除できます。',
];

/**
 * 独立 1 画面の月次締め（v2, 2026-12-18）: ホームの肥大化を防ぎ、毎月の締め確認と役員会レポート出力を
 * 専用画面として扱う。内部のチェック・締め・解除・1 枚出力は MonthCloseBlock をそのまま使う。
 */
export function MonthCloseSection({
  me,
  sections,
  onSection,
  onChanged,
}: {
  me: BooksMe;
  sections: readonly BooksSectionDef[];
  onSection: (s: BooksSection) => void;
  onChanged: () => void;
}) {
  return (
    <div className="pay-view" data-testid="books-month-close-page">
      <BooksPageHeader title="月次締め" purpose="毎月の残高と未処理を確認して月を締め、役員会資料を出します" help={HELP} />
      <MonthCloseBlock me={me} sections={sections} onSection={onSection} onChanged={onChanged} />
    </div>
  );
}
