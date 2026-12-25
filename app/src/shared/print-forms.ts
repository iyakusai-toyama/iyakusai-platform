// 印刷 › 申請用紙 (2026-12-25, ../../docs/print.md): blank forms the committee prints often, kept on the server outside
// this repository (it is public, and the forms belong to others).

/** How the form is printed: one side, or both sides turned on the long or the short edge. */
export type PrintFormSides = 'single' | 'long' | 'short';

export interface PrintForm {
  id: string;
  title: string;
  /** One or two lines under the title, or null. */
  note: string | null;
  sides: PrintFormSides;
}

export interface PrintFormsResponse {
  forms: PrintForm[];
  /** The folder is there but its list or one of its files cannot be used: the forms that can be are still listed. */
  broken: boolean;
}

export const printFormFileUrl = (id: string) => `/api/print-forms/${encodeURIComponent(id)}/file`;
