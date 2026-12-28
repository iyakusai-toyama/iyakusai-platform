import { useCallback, useState } from 'react';
import type { Persona } from '../../shared/api';
import { api, toFailure } from '../api';
import { entranceFeatures, entrancePeople, FULL_PERSONA_ID, HOME_HREF, isPagesDemo } from '../demoEntrance';
import { useLoader } from '../useLoader';
import { NavIcon } from './AppShell';
import { LoadStatus } from './LoadStatus';

/**
 * The demo's first screen (2026-12-28; until then a list of people under 「共有メール管理（テスト版）」, the app's first
 * name). It says what the app is, and every feature opens from here in one click, as the person with every
 * permission. The other people, to see what a permission changes, come after. `onEntered` gets the screen to open.
 */
export function DemoEntrance({ onEntered }: { onEntered: (href: string) => void }) {
  const loadPersonas = useCallback((signal: AbortSignal) => api<Persona[]>('GET', '/api/personas', undefined, signal), []);
  const personas = useLoader(loadPersonas);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function enter(id: string, href: string) {
    setError(null);
    setBusy(true);
    try {
      await api('POST', '/api/session', { userId: id });
      onEntered(href);
    } catch (err) {
      setError(toFailure(err).message);
      setBusy(false);
    }
  }

  const list = personas.data ?? [];
  const full = list.some((p) => p.id === FULL_PERSONA_ID);
  const people = entrancePeople(list);
  const pagesDemo = isPagesDemo();

  return (
    <main className="demo-entrance" data-testid="demo-entrance">
      <section className="demo-intro">
        <h1>委員会アプリのデモ</h1>
        <p>医薬祭実行委員会が、タスク・メール・会計・物品貸出などの仕事をまとめて行うアプリです。</p>
        {full && (
          <div className="demo-start">
            <button type="button" disabled={busy} data-persona={FULL_PERSONA_ID} onClick={() => void enter(FULL_PERSONA_ID, HOME_HREF)}>
              すべての機能を見る
            </button>
            <span className="hint">登録もパスワードも不要です。</span>
          </div>
        )}
        <LoadStatus loader={personas} what="デモの準備" />
        {error && <p className="status error" role="alert">{error}</p>}
      </section>
      {full && (
        <section aria-labelledby="demo-features-heading">
          <h2 id="demo-features-heading">機能を選んで開く</h2>
          <ul className="demo-features">
            {entranceFeatures(pagesDemo).map((f) => (
              <li key={f.key}>
                <button type="button" disabled={busy} data-feature={f.key} onClick={() => void enter(FULL_PERSONA_ID, f.href)}>
                  <NavIcon name={f.key} />
                  <span>
                    <strong>{f.label}</strong>
                    <span className="demo-about">{f.about}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {pagesDemo && <p className="hint">備品を貸し出す「物品貸出」の画面は、この公開デモでは開けません。</p>}
        </section>
      )}
      {people.length > 0 && (
        <section aria-labelledby="demo-people-heading">
          <h2 id="demo-people-heading">{full ? 'ほかの委員として見る' : '見る人を選ぶ'}</h2>
          <p className="hint">担当によって、開ける画面とできる操作が変わります。入ったあとも、画面の上で切り替えられます。</p>
          <ul className="demo-people">
            {people.map((p) => (
              <li key={p.id}>
                <button type="button" disabled={busy} data-persona={p.id} onClick={() => void enter(p.id, HOME_HREF)}>
                  <strong>{p.title}</strong>
                  <span className="demo-about">{p.about}</span>
                  {p.name !== p.title && <span className="demo-name">{p.name}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
