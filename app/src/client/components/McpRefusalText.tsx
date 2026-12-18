import type { McpRefusal } from '../../shared/mcp';

/**
 * Why this member cannot connect an AI assistant: the same words on the consent page and in the settings. The consent
 * page opens the settings in another tab (it must stay open to finish); the settings move within the app.
 */
export function McpRefusalText({ refused, newTab = false }: { refused: McpRefusal; newTab?: boolean }) {
  if (refused === 'temporary_staff') return <>臨時スタッフのアカウントでは、AI を接続できません。</>;
  if (refused === 'not_listed') return <>いまは、試行の対象の委員だけが AI を接続できます。</>;
  return (
    <>
      AI を接続するには、2段階認証（パスキーか認証アプリ）が必要です。
      <a href="/#/settings/mfa" {...(newTab ? { target: '_blank', rel: 'noopener' } : {})}>
        設定 › 2段階認証
      </a>
      で登録してから、もう一度接続してください。
    </>
  );
}
