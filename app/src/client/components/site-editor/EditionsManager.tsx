import { useCallback, useMemo, useRef, useState } from 'react';
import { siteEditionStateName, siteEditorBase } from '../../../shared/site-editor';
import { siteEditionsStateOf, type SiteEditionsState } from '../../../shared/site-editions-manage';
import { ThemePanel } from './ThemePanel';
import { TypesPanel } from './TypesPanel';

// 年のサイトの管理 on the Webサイト tab, for access administrators only. Since 2026-12-07 the years' sites are made, set
// up, switched, switched back and taken off on the editor's own screen 「年のサイト」 (WebGenEngine's editions.html, through
// this app's relay: docs/site-editor.md §1.1); here is the way in to it. Each site's theme and data types are still
// changed here, under its row, until the editor's screen has them too; its fonts open on the editor's design screen.

type PanelKind = 'theme' | 'types';
type Open = { kind: PanelKind; id: string } | null;

/** $editorBase: the paths of the edition chosen on the tab (siteEditorBase), so the editor's screen opens on it. */
export function EditionsManager({ answer, editorBase }: { answer: unknown; editorBase: string }) {
  // null: the editor's server keeps no editions yet (its list is 404).
  const state = useMemo<SiteEditionsState | null>(() => (answer === null ? null : siteEditionsStateOf(answer)), [answer]);
  const editions = useMemo(() => state?.editions ?? [], [state]);
  const [chosen, setOpen] = useState<Open>(null);
  // The list is read again when one comes back from the editor's tab: an edition taken off there takes its panel, and
  // the changes not saved in it, away.
  const open = chosen && editions.some((e) => e.id === chosen.id) ? chosen : null;
  // A panel with changes not saved yet: leaving it asks first.
  const dirty = useRef(false);
  const setDirty = useCallback((d: boolean) => {
    dirty.current = d;
  }, []);
  const show = (next: Open) => {
    if (open && dirty.current && !window.confirm('直した内容がまだ保存されていません。捨てて別の画面を開きますか？')) return;
    dirty.current = false;
    setOpen(next);
  };
  const isOpen = (kind: PanelKind, id: string) => open !== null && open.kind === kind && open.id === id;
  const toggle = (kind: PanelKind, id: string) => show(isOpen(kind, id) ? null : { kind, id });

  // An editor's server older than the ways of managing (its list says no `switching`) has neither the editor's screen of
  // the years' sites nor the theme and data types: only why is said.
  if (state && !state.manageable)
    return (
      <section className="site-manage" aria-labelledby="site-manage-title" data-testid="site-manage">
        <h3 id="site-manage-title">年のサイトの管理</h3>
        <p className="status warning" data-testid="site-manage-old">
          Webサイトの編集サーバーの版が古いため、年のサイトの管理（年のサイトの画面・テーマ・データの型）を使えません。システム課に知らせてください。年のサイトを選んで書くことは、今までどおりできます。
        </p>
      </section>
    );

  return (
    <section className="site-manage" aria-labelledby="site-manage-title" data-testid="site-manage">
      <h3 id="site-manage-title">年のサイトの管理</h3>
      {state === null ? (
        // The editor's screen cannot make the first one (it names today's site too): the server's operator does.
        <p className="hint" data-testid="site-manage-none">
          まだ年ごとのサイトはありません。最初の年のサイトは、システム課がサーバーで作ります（画面からは作れません）。
        </p>
      ) : (
        <>
          <p className="hint">年のサイトを作る・設定を直す・入れ替える・入れ替えを取り消す・外すは、Webサイトの編集サーバーの画面「年のサイト」で行います。ここは権限管理者だけに出ています。</p>
          <p className="site-manage-open">
            <a className="button secondary" href={`${editorBase}/editor/editions.html`} target="_blank" rel="noopener" aria-label="年のサイトの画面を開く（別のタブで開く）" data-testid="site-manage-open">
              年のサイトの画面を開く
            </a>
          </p>
          {editions.length > 0 && (
            <>
              <p className="hint">テーマとデータの型は、年のサイトごとに下の行から直します。書体は「書体」から別のタブで開きます。</p>
              <ul className="site-edition-list" data-testid="site-manage-list">
                {editions.map((e) => (
                  <li key={e.id} className="site-edition" data-testid="site-manage-edition" data-edition={e.id}>
                    <div className="site-edition-head">
                      <span className="site-edition-name">{e.label}</span>
                      <span className={`chip site-edition-state site-edition-${e.state}`}>{siteEditionStateName(e.state)}</span>
                    </div>
                    <div className="site-edition-actions">
                      {(['theme', 'types'] as const).map((kind) => (
                        <button key={kind} type="button" className="secondary" aria-expanded={isOpen(kind, e.id)} aria-label={`「${e.label}」の${PANEL_NAMES[kind]}`} onClick={() => toggle(kind, e.id)} data-testid={`site-manage-${kind}`}>
                          {PANEL_NAMES[kind]}
                        </button>
                      ))}
                      {e.state !== 'past' && (
                        <a className="button secondary" href={`${siteEditorBase(e.id)}/editor/design.html`} target="_blank" rel="noopener" aria-label={`「${e.label}」の書体（別のタブで開く）`} data-testid="site-manage-design">
                          書体
                        </a>
                      )}
                    </div>
                    {open && open.id === e.id && (
                      <div className="site-edition-panel" role="group" aria-label={`「${e.label}」の${PANEL_NAMES[open.kind]}`} data-testid={`site-manage-panel-${open.kind}`}>
                        {open.kind === 'theme' && <ThemePanel edition={e} onDirty={setDirty} onClose={() => show(null)} />}
                        {open.kind === 'types' && <TypesPanel edition={e} onDirty={setDirty} onClose={() => show(null)} />}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

const PANEL_NAMES: Record<PanelKind, string> = { theme: 'テーマ', types: 'データの型' };
