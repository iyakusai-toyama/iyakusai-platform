import { useEffect, useRef, useState } from 'react';
import { BOOKS_LIMITS } from '../../../../shared/books';
import { addPicked } from '../receiptFiles';
import './claim-form.css';

// The receipts of a claim, at the top of the claim form (2026-12-12, 見直し R6・12/7 A-a): on a phone the first button
// opens the camera ([レシートを撮る]), and [写真・PDF を選ぶ] stays for the album and for a PDF. What is picked is shown
// as small pictures, so the member reads the receipt while typing the amount below. The files are still sent after
// the claim is saved (ClaimsSection's ClaimForm), as before. The shared ReceiptPicker (common.tsx) of 記帳 is not
// changed. The pictures are drawn on this device into data: addresses (the app's CSP takes data: images, not blob:).

/** The camera's input takes the pictures the server reads (books.ts RECEIPT_TYPES), not every image/* (HEIC). */
const PHOTO_TYPES = 'image/jpeg,image/png,image/webp';
/** The long side of a small picture, in device pixels (shown at 96 CSS pixels, sharp on a 2.5× screen). */
const THUMB_PX = 240;

export function ClaimReceiptPicker({ files, onFiles, max, hint }: { files: File[]; onFiles: (files: File[]) => void; max: number; hint?: string }) {
  const full = files.length >= max;
  // Those that did not fit, or are too large to send: named here rather than left out in silence (2026-12-31).
  const [left, setLeft] = useState<string | null>(null);
  const add = (picked: FileList | null) => {
    const added = addPicked(files, picked, max);
    setLeft(added.left);
    onFiles(added.files);
  };
  return (
    <fieldset className="books-picker claim-picker" data-testid="claim-picker">
      <legend>領収書（写真か PDF）</legend>
      <div className="books-upload claim-upload">
        {/* Shown on a touch screen only (claim-form.css): a computer has no camera to point at a receipt. */}
        <FileButton className="secondary claim-camera" label="レシートを撮る" accept={PHOTO_TYPES} capture disabled={full} onPick={add} testId="claim-camera" icon />
        <FileButton className="secondary" label={files.length > 0 ? '写真・PDF を追加' : '写真・PDF を選ぶ'} accept="image/jpeg,image/png,image/webp,application/pdf" multiple disabled={full} onPick={add} testId="claim-files" />
        <span className="hint">{full ? `1 件に添付できるのは ${BOOKS_LIMITS.receipts} 枚までです。` : (hint ?? 'あとから添付することもできます。')}</span>
      </div>
      {left && (
        <p className="status warning" role="alert" data-testid="picked-left-out">
          {left}
        </p>
      )}
      {/* The pictures right above the amount: the receipt is read while its figures are typed. */}
      {files.length > 0 && (
        <ul className="claim-thumbs" aria-label="選んだ領収書">
          {files.map((f, i) => (
            <PickedReceipt key={`${f.name}:${f.size}:${f.lastModified}:${i}`} file={f} onRemove={() => {
                setLeft(null);
                onFiles(files.filter((_, j) => j !== i));
              }}
            />
          ))}
        </ul>
      )}
    </fieldset>
  );
}

function FileButton({ className, label, accept, capture, multiple, disabled, onPick, testId, icon }: { className: string; label: string; accept: string; capture?: boolean; multiple?: boolean; disabled: boolean; onPick: (files: FileList | null) => void; testId: string; icon?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <label className={`button ${className} ${disabled ? 'disabled' : ''}`}>
      {icon && <CameraIcon />}
      {label}
      <input
        ref={input}
        type="file"
        accept={accept}
        capture={capture ? 'environment' : undefined}
        multiple={multiple}
        disabled={disabled}
        onChange={(e) => {
          onPick(e.target.files);
          if (input.current) input.current.value = '';
        }}
        className="sr-only"
        data-testid={testId}
      />
    </label>
  );
}

function PickedReceipt({ file, onRemove }: { file: File; onRemove: () => void }) {
  const picture = useSmallPicture(file);
  const pdf = file.type === 'application/pdf';
  return (
    <li className="claim-thumb">
      {picture ? <img src={picture} alt="" /> : <span className="claim-thumb-mark" aria-hidden="true">{pdf ? 'PDF' : '写真'}</span>}
      <span className="books-picked-name">{file.name}</span>
      <button type="button" className="secondary" onClick={onRemove} aria-label={`${file.name} を削除`}>
        削除
      </button>
    </li>
  );
}

/** A small JPEG of a picked photo as a data: address; null for a PDF, or a picture this browser cannot draw. */
function useSmallPicture(file: File): string | null {
  const [drawn, setDrawn] = useState<{ file: File; url: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void smallPicture(file).then((url) => {
      if (live) setDrawn({ file, url });
    });
    return () => {
      live = false;
    };
  }, [file]);
  return drawn?.file === file ? drawn.url : null;
}

async function smallPicture(file: File): Promise<string | null> {
  if (!file.type.startsWith('image/') || typeof createImageBitmap !== 'function') return null;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, THUMB_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext('2d');
    if (!g) return null;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch {
    return null;
  }
}

function CameraIcon() {
  return (
    <svg className="claim-camera-icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path d="M9 4.5h6l1.5 2H20a1.5 1.5 0 0 1 1.5 1.5v10.5A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5V8A1.5 1.5 0 0 1 4 6.5h3.5z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
      <circle cx="12" cy="13" r="3.8" fill="none" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}
