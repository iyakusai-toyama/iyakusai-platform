import { siteEditionsManageable } from '../../../shared/site-editions-manage';

// 年のサイトの管理 on the Webサイト tab, for access administrators only: the way in to the editor's own screen 「年のサイト」
// (WebGenEngine's editions.html, through this app's relay: docs/site-editor.md §1.1). The years' sites are made, set up,
// switched, switched back and taken off there (since 2026-12-07), and each one's theme, data types and fonts are opened
// from its row there (WebGenEngine de0d431's theme.html and types.html, beside the screen; until then they were changed
// here). One way in rather than a row per site here: the rows would copy the screen's own rules (which sites get which
// page, and from which folder) and point at pages an older editor's server does not have.

/** $editorBase: the paths of the edition chosen on the tab (siteEditorBase), so the editor's screen opens on it. */
export function EditionsManager({ answer, editorBase }: { answer: unknown; editorBase: string }) {
  // An editor's server older than the ways of managing (its list says no `switching`) has no screen of the years'
  // sites: only why is said. null: the editor's server keeps no editions yet (its list is 404).
  if (answer !== null && !siteEditionsManageable(answer))
    return (
      <section className="site-manage" aria-labelledby="site-manage-title" data-testid="site-manage">
        <h3 id="site-manage-title">年のサイトの管理</h3>
        <p className="status warning" data-testid="site-manage-old">
          Webサイトの編集サーバーの版が古いため、年のサイトの画面（作る・入れ替え・テーマ・データの型など）を使えません。システム課に知らせてください。年のサイトを選んで書くことは、今までどおりできます。
        </p>
      </section>
    );

  return (
    <section className="site-manage" aria-labelledby="site-manage-title" data-testid="site-manage">
      <h3 id="site-manage-title">年のサイトの管理</h3>
      {answer === null ? (
        // The editor's screen cannot make the first one (it names today's site too): the server's operator does.
        <p className="hint" data-testid="site-manage-none">
          まだ年ごとのサイトはありません。最初の年のサイトは、システム課がサーバーで作成します（画面からは作成できません）。
        </p>
      ) : (
        <>
          <p className="hint" data-testid="site-manage-hint">
            年のサイトを作る・設定を直す・入れ替える・入れ替えを取り消す・外すは、Webサイトの編集サーバーの画面「年のサイト」で行います。テーマ・データの型・書体も、その画面で年のサイトごとの行から開きます。ここは権限管理者だけに出ています。
          </p>
          <p className="site-manage-open">
            <a className="button secondary" href={`${editorBase}/editor/editions.html`} target="_blank" rel="noopener" aria-label="年のサイトの画面を開く（別のタブで開く）" data-testid="site-manage-open">
              年のサイトの画面を開く
            </a>
          </p>
        </>
      )}
    </section>
  );
}
