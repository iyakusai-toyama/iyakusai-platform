import { overLimit } from '../textLimit';

/** Under a field: how far its text is over what the server takes. Nothing within the limit. */
export function OverLimit({ label, value, max }: { label: string; value: string; max: number }) {
  const text = overLimit(label, value, max);
  return text ? (
    <p className="field-failed" role="alert">
      {text}
    </p>
  ) : null;
}
