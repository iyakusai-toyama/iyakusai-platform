import { FEATURE_CONFIG_INFO, FEATURE_CONFIG_KEYS, type FeatureConfigKey, type FeatureConfigState, type FeatureConfigView } from '../../shared/feature-config.js';

// 設定 › 期限と見張り › 任意の機能の設定 (2026-12-11, ../../../docs/watch.md). Two steps, both when the server starts:
// mailbox/config.ts reads each optional feature's file (none / could not be used, and why / read), then the server
// builds the feature (runtime.ts, mailbox/routes.ts) and says here whether it started. A feature whose file was read is
// shown as working only once it said so: until then it is 分からない. Nothing is read again later (the files are read
// once; a fix needs a restart), so the screen shows what the start saw.

/** The first step, from mailbox/config.ts. `reason` is safeConfigReason's. */
export interface FeatureConfigResult {
  key: FeatureConfigKey;
  state: 'read' | 'off' | 'config_error';
  reason: string | null;
}

const MAX_REASON = 240;

// The parts of a message that must never reach the screen, should a configuration error ever carry them. The errors
// are written not to (they name the key and the form, never a value or a path), so this is the second line.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const URL_HOST = /\b([a-z][a-z0-9+.-]*:\/\/)(\[[0-9a-f:.]*\](?::\d+)?|[^\s/?#、。，（）「」<>()]+)/gi;
const EMAIL = /[^\s@、。（）「」<>()]+@[^\s@、。（）「」<>()]+\.[a-z]{2,}/gi;
const WINDOWS_PATH = /(?:\b[a-z]:[\\/]|\\\\)[^\s、。（）「」<>()]*/gi;
const HOME_PATH = /(^|[\s（「(:：])((?:~|\.{1,2})\/[^\s、。（）「」<>()]*)/g;
// Three parts or more (/home/…/…), or two ending in a file name (/srv/x.key): the forms the errors give (/bank/callback, /d/) stay.
const POSIX_PATH = /(?<![\w:/])\/(?:(?:[^\s/、。（）「」<>()]+\/){2,}[^\s、。（）「」<>()]*|(?:[^\s/、。（）「」<>()]+\/)+[^\s/、。（）「」<>()]+\.[a-z0-9]{1,8}\b)/gi;
const LONG_VALUE = /[A-Za-z0-9+/=_.-]{32,}/g;

/** A host as an error's example writes it (https://ホスト名, http://wge:8080, localhost), not a real one. */
function exampleHost(host: string): boolean {
  if (host.startsWith('[')) return false;
  const name = host.replace(/:\d*$/, '');
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(name) || name.includes('<')) return true;
  return !name.includes('.') && !/^\d+$/.test(name);
}

/**
 * A configuration error's message as the screen may show it: one line, at most 240 characters, without a host name
 * or address, a mail address, a path, or a long run of letters that could be a key or a token.
 */
export function safeConfigReason(message: string): string {
  let text = String(message).normalize('NFC').replace(CONTROL, ' ');
  text = text.replace(URL_HOST, (all: string, scheme: string, host: string) => (exampleHost(host) ? all : `${scheme}（ホスト名）`));
  text = text.replace(EMAIL, '（メールアドレス）');
  text = text.replace(WINDOWS_PATH, '（パス）');
  text = text.replace(HOME_PATH, (_all: string, before: string) => `${before}（パス）`);
  text = text.replace(POSIX_PATH, '（パス）');
  text = text.replace(LONG_VALUE, '（長い値）');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '理由を表示できません。サーバーのログを確認してください。';
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
}

/** The optional features of this server, as its start saw them (one per server, made in runtime.ts). */
export class FeatureStatusBoard {
  private readonly states = new Map<FeatureConfigKey, { state: FeatureConfigState; reason: string | null }>();

  constructor(
    results: readonly FeatureConfigResult[],
    /** When the files were read (the server's start), ISO. */
    readonly readAt: string,
  ) {
    for (const r of results) this.states.set(r.key, { state: r.state === 'read' ? 'unknown' : r.state, reason: r.state === 'config_error' ? r.reason : null });
  }

  /** The feature was built (its file had been read). */
  started(key: FeatureConfigKey): void {
    if (this.states.get(key)?.state === 'unknown') this.states.set(key, { state: 'on', reason: null });
  }

  /** Its file was read but the feature could not start. `reason`: a fixed text written in the code (the file or setting to look at). */
  stopped(key: FeatureConfigKey, reason: string): void {
    const now = this.states.get(key)?.state;
    if (now === 'unknown' || now === 'on') this.states.set(key, { state: 'start_error', reason: safeConfigReason(reason) });
  }

  state(key: FeatureConfigKey): FeatureConfigState | null {
    return this.states.get(key)?.state ?? null;
  }

  view(): FeatureConfigView {
    return {
      readAt: this.readAt,
      items: FEATURE_CONFIG_KEYS.flatMap((key) => {
        const s = this.states.get(key);
        return s ? [{ key, ...FEATURE_CONFIG_INFO[key], state: s.state, reason: s.reason }] : [];
      }),
    };
  }
}
