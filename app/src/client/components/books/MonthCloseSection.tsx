import type { BooksMe } from '../../../shared/books';
import type { BooksSection, BooksSectionDef } from './BooksView';
import { MonthCloseBlock } from './MonthCloseBlock';
import { BooksPageHeader } from './ui/BooksPageHeader';

const REPORT_HELP = [
  '締めた月の「役員会に出す 1 枚」が開きます。月を選ぶと、その月の 1 枚に変わります。そのまま印刷できます。まだ締めていない月は、「締める前の途中の数字」として出ます。',
  'その下に、次に締める月の進み具合（残っている項目）があります。締めと解除は会計課が「月次締め」でします。',
];

const HELP = [
  'まだ締めていない最初の月から、選んだ月までをまとめて締めます。「残りあり」の項目があっても締められます。何が残っていたかは、締めの記録に残ります。',
  '「役員会に出す 1 枚」をそのまま印刷できます。まだ締めていない月は、「締める前の途中の数字」として出ます。解除できるのは、最後に締めた分だけです。',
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
  readOnly = false,
}: {
  me: BooksMe;
  /** 閲覧's 月次の報告 (2026-12-21): the months closed and the sheet, without 締める・解除. */
  readOnly?: boolean;
  sections: readonly BooksSectionDef[];
  onSection: (s: BooksSection) => void;
  onChanged: () => void;
}) {
  return (
    <div className="pay-view" data-testid={readOnly ? 'books-month-report-page' : 'books-month-close-page'}>
      {readOnly ? (
        <BooksPageHeader title="月次の報告" purpose="役員会に出す月ごとの 1 枚と、次の締めの進み具合を見ます" help={REPORT_HELP} />
      ) : (
        <BooksPageHeader title="月次締め" purpose="毎月の残高と未処理を確認して月を締め、役員会資料を出します" help={HELP} />
      )}
      <MonthCloseBlock me={readOnly ? { ...me, canEdit: false } : me} sections={sections} onSection={onSection} onChanged={onChanged} report={readOnly} />
    </div>
  );
}
