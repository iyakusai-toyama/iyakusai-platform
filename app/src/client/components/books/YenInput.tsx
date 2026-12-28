import { useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentProps, type Ref } from 'react';
import { AMOUNT, caretAfterGrouping, eraseThroughComma, groupYen, yenDigits } from './yenText';

// 金額の入力欄 (2026-12-28, 練習場の声「金額の数字は 3 桁ごとにカンマをつけると見やすい」): the commas come in as the
// amount is typed, and the screen that holds the value still gets the digits alone ('3300'). While a word is being
// converted (日本語入力) the text is left to the IME; the commas come in when it is settled.

type Props = Omit<ComponentProps<'input'>, 'type' | 'inputMode' | 'value' | 'onChange' | 'ref'> & {
  value: string;
  /** The amount typed, without its commas (what is no number comes as typed). */
  onValue: (text: string) => void;
  ref?: Ref<HTMLInputElement>;
};

const plain = (text: string) => {
  const digits = yenDigits(text);
  return AMOUNT.test(digits) ? digits : text;
};

export function YenInput({ value, onValue, ref, ...rest }: Props) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!, []);
  /** The text while the IME has it. */
  const [composing, setComposing] = useState<string | null>(null);
  /** Where the caret goes once the grouped text is drawn. */
  const caret = useRef<number | null>(null);
  /** Drawn again even when the digits stayed the same (a space typed), so that the caret goes back to its place. */
  const [, drawAgain] = useState(0);
  const shown = composing ?? groupYen(value);

  useLayoutEffect(() => {
    const at = caret.current;
    caret.current = null;
    if (at !== null && input.current && document.activeElement === input.current) input.current.setSelectionRange(at, at);
  });

  const take = (text: string, at: number) => {
    caret.current = caretAfterGrouping(text.slice(0, at), groupYen(text));
    drawAgain((n) => n + 1);
    onValue(plain(text));
  };

  return (
    <input
      autoComplete="off"
      {...rest}
      ref={input}
      type="text"
      inputMode="numeric"
      value={shown}
      onChange={(e) => {
        const el = e.target;
        const native = e.nativeEvent as InputEvent;
        if (native.isComposing) {
          setComposing(el.value);
          onValue(plain(el.value));
          return;
        }
        const at = el.selectionStart ?? el.value.length;
        const erased = eraseThroughComma(shown, el.value, at, native.inputType ?? '');
        if (erased) take(erased.text, erased.caret);
        else take(el.value, at);
      }}
      onCompositionEnd={(e) => {
        const el = e.currentTarget;
        setComposing(null);
        take(el.value, el.selectionStart ?? el.value.length);
      }}
    />
  );
}
