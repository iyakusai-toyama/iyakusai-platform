import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { LIVE_WATCH_PATH, type LiveScreen, type LiveShot } from '../../shared/live-view';
import { api, toFailure } from '../api';
import { draw, EMPTY_PAGE, type Drawn } from './draw';

const AGAIN_MS = 3_000;

/** One member's screen, as large as its place allows. Only to look at: no click or key reaches it. */
export function Mirror({ screen }: { screen: LiveScreen }) {
  const { id, shot, tooLarge } = screen;
  const frame = useRef<HTMLIFrameElement>(null);
  const place = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  /** Why the server gives no copy (it could not note who looks). */
  const [refused, setRefused] = useState<string | null>(null);
  const [size, setSize] = useState({ width: screen.width, height: screen.height });
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null);

  // The newest copy, one after the other: one that came while another was drawn is drawn next.
  const newest = useRef(shot);
  const waiting = useRef<(() => void) | null>(null);
  useEffect(() => {
    newest.current = shot;
    waiting.current?.();
  }, [shot]);
  useEffect(() => {
    if (!ready) return;
    const gone = new AbortController();
    let done: number | null = null;
    const pause = (ms?: number) =>
      new Promise<void>((go) => {
        waiting.current = go;
        if (ms) window.setTimeout(go, ms);
      });
    const run = async () => {
      while (!gone.signal.aborted) {
        const number = newest.current;
        if (number === null || number === done) {
          await pause();
          continue;
        }
        try {
          const copy = await api<LiveShot>('GET', `${LIVE_WATCH_PATH}/${id}/shot`, undefined, gone.signal);
          const page = frame.current?.contentDocument;
          if (!page) return;
          setSize({ width: copy.width, height: copy.height });
          setDrawn(await draw(page, copy));
          setRefused(null);
          done = number;
        } catch (err) {
          if (gone.signal.aborted) return;
          // Closed meanwhile, or out of reach: the list above says so.
          const { status, message } = toFailure(err);
          setRefused(status === 503 ? message : null);
          await pause(AGAIN_MS);
        }
      }
    };
    void run();
    return () => {
      gone.abort();
      waiting.current?.();
    };
  }, [id, ready]);

  useEffect(() => {
    const box = place.current;
    if (!box) return;
    const watch = new ResizeObserver(() => setRoom({ width: box.clientWidth, height: box.clientHeight }));
    watch.observe(box);
    return () => watch.disconnect();
  }, []);

  const scale = room ? Math.min(1, room.width / size.width, room.height / size.height) : 0;
  const message = refused ? refused : tooLarge ? 'この画面は大きすぎて映せません。' : drawn === null ? '画面を待っています…' : drawn === 'old' ? '更新前の版が開いたままのため、見た目が崩れています。本人が画面を読み込み直すと直ります。' : null;
  // Out of sight rather than out of the page until it is drawn: what is not laid out cannot be scrolled to its place.
  const fit: CSSProperties = { width: size.width * scale, height: size.height * scale, visibility: drawn === null || tooLarge || refused ? 'hidden' : undefined };
  return (
    <div className="live-mirror" ref={place}>
      <div className="live-mirror-fit" style={fit}>
        <iframe ref={frame} title="画面の写し" sandbox="allow-same-origin" srcDoc={EMPTY_PAGE} tabIndex={-1} aria-hidden="true" inert onLoad={() => setReady(true)} style={{ width: size.width, height: size.height, transform: `scale(${scale})` }} />
      </div>
      {message && <p className="live-mirror-note">{message}</p>}
    </div>
  );
}
