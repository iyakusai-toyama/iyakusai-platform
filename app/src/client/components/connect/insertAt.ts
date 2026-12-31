/**
 * The field's text with these letters where its cursor is, and where the cursor goes then. `used`: the person has been
 * in the field; else they go to its start (the browser puts the cursor of an untouched field after the signature).
 */
export function insertAt(el: Pick<HTMLInputElement | HTMLTextAreaElement, 'value' | 'selectionStart' | 'selectionEnd'>, written: string, used: boolean): { text: string; caret: number } {
  const start = used ? (el.selectionStart ?? el.value.length) : 0;
  const end = used ? (el.selectionEnd ?? start) : 0;
  return { text: el.value.slice(0, start) + written + el.value.slice(end), caret: start + written.length };
}
