import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { LIVE_WATCH_PATH, type LiveScreen, type LiveWatchResponse } from '../../shared/live-view';
import { api, toFailure } from '../api';
import { ConfirmForm } from '../components/ConfirmForm';
import { useConfirm } from '../confirm';
import { Mirror } from './Mirror';
import './live-view.css';

// 設定 › みんなの画面 (2027-01-01, ../../../docs/live-view.md): the members' open screens side by side, one of them large on
// a click. Only to look at. The server is asked while this part of the settings is open and in view; the members whose
// card is in view are told that they are being looked at.

const ASK_EVERY_MS = 1_200;
/** While a copy is on its way. */
const ASK_SOON_MS = 400;
const BUSY_SECONDS = 60;

const device = ({ touch, width, height }: LiveScreen) => `${touch ? (Math.min(width, height) < 600 ? 'スマートフォン' : 'タブレット') : 'PC'} ${width}×${height}`;

function lastTouched({ idleSeconds }: LiveScreen): string {
  if (idleSeconds < BUSY_SECONDS) return '操作中';
  const minutes = Math.floor(idleSeconds / 60);
  return minutes < 60 ? `${minutes} 分前に操作` : `${Math.floor(minutes / 60)} 時間前に操作`;
}

const nameOf = (s: LiveScreen) => (s.own ? `${s.name}（自分のほかの端末）` : s.name);

export function LiveViewPanel({ active, onChanged }: { active: boolean; onChanged: () => void }) {
  const confirm = useConfirm();
  const locked = confirm?.until === 0;
  return (
    <section className="live-view" aria-labelledby="live-view-title" data-testid="live-view">
      <h3 id="live-view-title">みんなの画面</h3>
      <p>いまアプリを開いている委員の画面を、入力の途中も含めて見られます。見るだけで、代わりに操作はできません。</p>
      <ul className="hint live-view-notes">
        <li>見られている人の画面には「管理者がこの画面を見ています」と出ます。下に並んでいる人全員に出ます。</li>
        <li>パスワード帳、個人情報送信モードのメールの中身、パスワードやキーが表示されるところは映りません。</li>
        <li>
          だれがだれの画面を見たかは、<a href="#/settings/login">ログインの記録</a>に残ります（「失敗と制限だけ表示」を外すと見られます）。画面の中身は残りません。
        </li>
      </ul>
      {locked ? (
        <>
          <h4>みんなの画面を開くには本人確認が必要です</h4>
          <p className="hint">会計と連絡先と同じ、{confirm.hours} 時間ごとの確認です。一度確認すると、どれも開けます。</p>
          <ConfirmForm submitLabel="みんなの画面を開く" onDone={onChanged} testId="live-view-confirm" />
        </>
      ) : (
        active && <Screens />
      )}
    </section>
  );
}

function Screens() {
  const [screens, setScreens] = useState<LiveScreen[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<LiveScreen | null>(null);

  // The one opened; when that page was closed and the person has another open, that one.
  const large = opened && (screens?.find((s) => s.id === opened.id) ?? screens?.find((s) => s.person === opened.person) ?? null);
  const largeId = opened ? (large?.id ?? opened.id) : null;

  const inView = useRef(new Set<string>());
  const look = useRef<() => string[]>(() => []);
  const sooner = useRef<() => void>(() => undefined);
  useEffect(() => {
    look.current = () => (largeId ? [largeId] : [...inView.current]);
    sooner.current();
  }, [largeId]);
  const seen = useCallback((id: string, now: boolean) => {
    if (now) inView.current.add(id);
    else inView.current.delete(id);
    if (now) sooner.current();
  }, []);

  useEffect(() => {
    const gone = new AbortController();
    const pause = (ms: number) =>
      new Promise<void>((go) => {
        const timer = window.setTimeout(go, ms);
        // A moment, so that the cards coming into view together are asked for together.
        sooner.current = () => window.setTimeout(() => (window.clearTimeout(timer), go()), 50);
      });
    const run = async () => {
      while (!gone.signal.aborted) {
        let next = ASK_EVERY_MS;
        if (document.visibilityState === 'visible') {
          const asked = look.current();
          try {
            const { screens: now } = await api<LiveWatchResponse>('POST', LIVE_WATCH_PATH, { look: asked }, gone.signal);
            setScreens(now);
            setError(null);
            if (now.some((s) => asked.includes(s.id) && s.shot === null && !s.tooLarge)) next = ASK_SOON_MS;
          } catch (err) {
            if (gone.signal.aborted) return;
            setError(toFailure(err).message);
          }
        }
        await pause(next);
      }
    };
    void run();
    return () => gone.abort();
  }, []);

  const step = (by: 1 | -1) => {
    if (!screens?.length) return;
    const at = screens.findIndex((s) => s.id === largeId);
    setOpened(screens[at < 0 ? 0 : (at + by + screens.length) % screens.length]!);
  };

  return (
    <>
      {error && (
        <p className="status error" role="alert">
          画面の一覧を更新できませんでした: {error}（自動でやり直します）
        </p>
      )}
      {screens === null ? (
        !error && <p className="hint">読み込み中…</p>
      ) : screens.length === 0 ? (
        <p className="empty" data-testid="live-view-empty">
          いまアプリを開いている人はほかにいません。だれかが開くと、ここに自動で出ます。
        </p>
      ) : (
        <>
          <p data-testid="live-view-count">
            {new Set(screens.map((s) => s.person)).size} 人が開いています
            {screens.length > new Set(screens.map((s) => s.person)).size && `（画面は ${screens.length} 枚）`}。押すと大きく見られます。
          </p>
          <ul className="live-cards">
            {screens.map((s) => (
              <Card key={s.id} screen={s} drawn={opened === null} onSeen={seen} onOpen={setOpened} />
            ))}
          </ul>
        </>
      )}
      <p className="hint">出ないもの：物品貸出の画面、ログインしていない人、ほかのタブやアプリの後ろに隠れている画面。</p>
      {opened && <Large screen={large} name={nameOf(large ?? opened)} many={(screens?.length ?? 0) > 1} onStep={step} onClose={() => setOpened(null)} />}
    </>
  );
}

function Card({ screen, drawn, onSeen, onOpen }: { screen: LiveScreen; drawn: boolean; onSeen: (id: string, now: boolean) => void; onOpen: (screen: LiveScreen) => void }) {
  const { id } = screen;
  const card = useRef<HTMLLIElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const watch = new IntersectionObserver((entries) => {
      const now = entries.at(-1)!.isIntersecting;
      setNear(now);
      onSeen(id, now);
    });
    watch.observe(card.current!);
    return () => {
      watch.disconnect();
      onSeen(id, false);
    };
  }, [id, onSeen]);
  return (
    <li ref={card} className="live-card" data-testid="live-card">
      <div className="live-card-screen">{near && drawn && <Mirror screen={screen} />}</div>
      <div className="live-card-text">
        <button type="button" className="link-button" onClick={() => onOpen(screen)}>
          {nameOf(screen)}
        </button>
        <span className="live-card-title">{screen.title}</span>
        <span className="live-card-note">
          {lastTouched(screen)}・{device(screen)}
        </span>
        <span className="live-card-note">{screen.role}</span>
      </div>
    </li>
  );
}

function Large({ screen, name, many, onStep, onClose }: { screen: LiveScreen | null; name: string; many: boolean; onStep: (by: 1 | -1) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const box = dialog.current;
    box?.showModal();
    return () => box?.close();
  }, []);
  const keys = (e: KeyboardEvent) => {
    if (!many || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft') onStep(-1);
    else if (e.key === 'ArrowRight') onStep(1);
  };
  return (
    <dialog ref={dialog} className="live-large" aria-labelledby="live-large-name" onClose={onClose} onKeyDown={keys} data-testid="live-large">
      <header>
        <div className="live-large-who">
          <h3 id="live-large-name">{name}</h3>
          {screen && (
            <p>
              <strong>{screen.title}</strong>
              <span>
                {lastTouched(screen)}・{device(screen)}
              </span>
              <span>{screen.role}</span>
            </p>
          )}
        </div>
        <div className="live-large-buttons">
          {many && (
            <>
              <button type="button" className="secondary" onClick={() => onStep(-1)}>
                前の人
              </button>
              <button type="button" className="secondary" onClick={() => onStep(1)}>
                次の人
              </button>
            </>
          )}
          <button type="button" onClick={() => dialog.current?.close()}>
            閉じる
          </button>
        </div>
      </header>
      {screen ? (
        <Mirror key={screen.id} screen={screen} />
      ) : (
        <p className="live-large-gone" role="status">
          この人の画面は、閉じられたか、ほかの画面の後ろに隠れています。また開くと、ここに自動で出ます。
        </p>
      )}
    </dialog>
  );
}
