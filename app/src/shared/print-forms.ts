// 印刷 › 申請用紙 (2026-12-25, ../../docs/print.md): forms the committee prints often, kept on the server outside this
// repository (it is public, and the forms belong to others). Printed blank, or with what is typed in the browser set on
// them (入力して印刷, 2026-12-27): where each entry goes is written beside the form, in the same list.

/** How the form is printed: one side, or both sides turned on the long or the short edge. */
export type PrintFormSides = 'single' | 'long' | 'short';

/** [left, top, width, height] in points from the top left of the page. What is typed is set in the middle of the height. */
export type FillBox = [number, number, number, number];
/** [left, width] of a column of the table of days. */
export type FillColumn = [number, number];

export const DATE_PARTS = ['reiwa', 'month', 'day', 'weekday', 'hour', 'minute'] as const;
export type DatePart = (typeof DATE_PARTS)[number];

interface FillFieldBase {
  id: string;
  label: string;
  /** The page of the PDF, from 1. */
  page: number;
}

export interface FillTextField extends FillFieldBase {
  type: 'text' | 'tel' | 'number';
  box: FillBox;
  align: 'left' | 'center' | 'right';
  multiline: boolean;
  /** Said after the entry on the screen (台), as it is printed on the form. */
  unit: string | null;
  /** What the entry opens with; `me`: the name of the person signed in. */
  initial: string | null;
}

export interface FillDateField extends FillFieldBase {
  type: 'date';
  /** The places of the parts the form asks for. With `hour`, the screen asks for the time too. */
  at: Partial<Record<DatePart, FillBox>>;
  today: boolean;
  /** The date this one follows (使用の終わり after 使用の始まり): it takes the same day, and cannot be earlier. */
  after: string | null;
}

export type FillField = FillTextField | FillDateField;

/** A table with a line for each day of one month (1日–31日), as on the back of the form. */
export interface FillDays {
  label: string;
  note: string | null;
  page: number;
  /** The top of the line of the 1st, and the height of a line. */
  top: number;
  row: number;
  month: FillBox;
  weekday: FillColumn;
  time: FillColumn;
  purpose: FillColumn;
  count: FillColumn;
  total: FillBox;
}

export interface PrintFormFill {
  fields: FillField[];
  days: FillDays | null;
}

export interface PrintForm {
  id: string;
  title: string;
  /** One or two lines under the title, or null. */
  note: string | null;
  sides: PrintFormSides;
  /** What can be typed on it, or null: it is printed blank only. */
  fill: PrintFormFill | null;
}

export interface PrintFormsResponse {
  forms: PrintForm[];
  /** The folder is there but its list or one of its files cannot be used: the forms that can be are still listed. */
  broken: boolean;
}

export const PRINT_FORM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const printFormFileUrl = (id: string) => `/api/print-forms/${encodeURIComponent(id)}/file`;