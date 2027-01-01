import { useCallback, useEffect, useState } from 'react';
import { MCP_SCOPE_LABELS, type McpConnectionView, type McpConnectionsResponse } from '../../shared/mcp';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import { McpRefusalText } from './McpRefusalText';
import './mfa.css';

/**
 * 設定 › AI の接続 (MCP, 2026-12-18, ../../../docs/mcp.md): how a member connects their own AI assistant, what it may
 * do, and the member's connections, each of which they can revoke. Access administrators also see every member's
 * connections (names and hosts only: never the mail or the tasks). The part leaves the settings while the server has
 * no mcp.json (`enabled: false`).
 */
export function McpConnectionsPanel({ onAvailable }: { onAvailable?: (ok: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<McpConnectionsResponse>('GET', '/api/mcp/connections', undefined, signal);
    },
    [refresh],
  );
  const data = useLoader(load);
  useEffect(() => {
    if (data.data) onAvailable?.(data.data.enabled);
    else if (data.error && [401, 403, 404].includes(data.error.status)) onAvailable?.(false);
  }, [data.data, data.error, onAvailable]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);

  const d = data.data;
  if (d && !d.enabled) return null;

  const copy = (endpoint: string) => {
    if (!navigator.clipboard) return setCopied('failed');
    navigator.clipboard.writeText(endpoint).then(
      () => setCopied('done'),
      () => setCopied('failed'),
    );
  };

  const revoke = (c: McpConnectionView) => {
    const whose = c.memberName ? `${c.memberName} さんの` : '';
    if (!window.confirm(`${whose}${c.clientName}（${c.clientHost}）の接続を取り消しますか？ この AI は、もう一度接続するまでメールやタスクを扱えなくなります。`)) return;
    setBusy(c.id);
    setMessage(null);
    void api('POST', `/api/mcp/connections/${encodeURIComponent(c.id)}/revoke`, {})
      .then(() => {
        setMessage({ text: `${whose}${c.clientName} の接続を取り消しました。`, error: false });
        setRefresh((n) => n + 1);
      })
      .catch((err: unknown) => {
        setMessage({ text: toFailure(err).message, error: true });
        setRefresh((n) => n + 1);
      })
      .finally(() => setBusy(null));
  };

  const row = (c: McpConnectionView) => (
    <li key={c.id} data-testid={`mcp-connection-${c.id}`}>
      <div>
        {c.memberName && <span className="mcp-member">{c.memberName}：</span>}
        <strong>{c.clientName}</strong>（{c.clientHost}）
      </div>
      {c.returnUri && (
        <div className="hint" data-testid={`mcp-return-uri-${c.id}`}>
          戻り先（登録した AI）：<code className="mcp-return-uri">{c.returnUri}</code>
        </div>
      )}
      <div className="hint">範囲：{c.scopes.map((s) => MCP_SCOPE_LABELS[s]).join('、')}</div>
      <div className="hint">
        接続：{fmtDate(c.createdAt)}・最後に使った日時：{c.lastUsedAt ? fmtDate(c.lastUsedAt) : 'まだ使っていません'}・期限：{fmtDate(c.expiresAt)}
      </div>
      <button type="button" className="secondary" disabled={busy !== null} onClick={() => revoke(c)} data-testid={`mcp-revoke-${c.id}`}>
        {busy === c.id ? '取り消し中…' : '接続を取り消す'}
      </button>
    </li>
  );

  return (
    <section className="mcp-connections" aria-labelledby="mcp-connections-title" data-testid="mcp-connections" data-live-private="AI の接続">
      <h3 id="mcp-connections-title">AI の接続</h3>
      <p>自分の AI（Claude など）を統合システムに接続すると、自分の権限の範囲で、メールとタスクを AI に扱わせられます。AI はメールを送信できません（下書きの作成まで）。</p>
      <LoadStatus loader={data} what="AI の接続" />
      {d && (
        <>
          {d.refused && (
            <p className="status warning" role="status" data-testid="mcp-refused">
              <McpRefusalText refused={d.refused} />
            </p>
          )}
          {d.endpoint && (
            <div className="mcp-howto">
              <h4>接続のしかた</h4>
              <p className="hint">AI に、次の MCP サーバーの URL を登録します。</p>
              <div className="mcp-endpoint">
                <code data-testid="mcp-endpoint">{d.endpoint}</code>
                <button type="button" className="secondary" onClick={() => copy(d.endpoint!)}>
                  コピー
                </button>
              </div>
              {copied && (
                <p className={copied === 'done' ? 'hint' : 'status error'} role="status">
                  {copied === 'done' ? 'URL をコピーしました。' : 'コピーできませんでした。URL を選んでコピーしてください。'}
                </p>
              )}
              <ul className="hint">
                <li>
                  Claude Code：<code>claude mcp add --transport http iyakusai {d.endpoint}</code> を実行し、Claude Code の中で <code>/mcp</code> から認証します。
                </li>
                <li>そのほかの AI（claude.ai など）：MCP サーバー（カスタムコネクタ）を追加する画面に、この URL を入力します。接続できる AI は、委員会が認めたものだけです。</li>
              </ul>
              <p className="hint">接続するときに統合システムの同意の画面が開き、パスワードと 2段階認証を確認します。</p>
            </div>
          )}
          <p className="hint">
            使える範囲：{d.scopes.map((s) => MCP_SCOPE_LABELS[s]).join('、')}。接続は {d.connectionDays} 日続き、過ぎたら接続し直します。AI に読ませた内容は、接続した AI のサービスに送られます。
          </p>
          <h4>自分の接続</h4>
          {d.connections.length === 0 ? (
            <p className="hint">接続している AI はありません。</p>
          ) : (
            <ul className="mcp-connection-list" data-testid="mcp-own">
              {d.connections.map(row)}
            </ul>
          )}
          {d.all && (
            <>
              <h4>全員の接続</h4>
              <p className="hint">委員が接続している AI の一覧です。取り消すこともできます。メールやタスクの内容は、ここからは見えません。</p>
              {d.all.length === 0 ? (
                <p className="hint">接続している AI はありません。</p>
              ) : (
                <ul className="mcp-connection-list" data-testid="mcp-all">
                  {d.all.map(row)}
                </ul>
              )}
            </>
          )}
        </>
      )}
      {message && (
        <p className={message.error ? 'status error' : 'status'} role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
    </section>
  );
}
