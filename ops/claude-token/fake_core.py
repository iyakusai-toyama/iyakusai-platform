#!/usr/bin/env python3
"""試験用の偽の docker（2026-12-11）。test_claude_token.py が PATH の先頭の docker からこれを呼ぶ。本物には触らない。

真似るのは `docker exec -i iyakusai-core claude -p …` だけ（ほかは終了コード 99）。答えは、**呼ばれた時点の**
Bot の設定（環境変数 FAKE_CORE_SETTINGS の settings.json）の env.CLAUDE_CODE_OAUTH_TOKEN で決める。
これで試験は「新しいトークンを書いてから確かめた」「失敗したら戻した」を確かめられる。トークンに入れる目印：
  good    通る（modelUsage に claude-opus-5 など）
  auth    Claude が認証の誤りを返す（is_error・401）
  slow    30 秒待ってから通る（時間切れの試験）
  nocore  core のコンテナが無い（docker の誤り）
  echo    トークンを標準出力・標準エラーにそのまま出して失敗する（道具が出力を状態・記録に写さないことの試験）
  mutate  確かめの最中に settings.json を別の中身へ書き換えてから、認証の誤りを返す（Bot などが書いた場合の試験）
  hold    反映の錠を FAKE_CORE_HOLD 秒握る子を残してから通る（終わりの状態の書き込みを待たせる試験）
  nomodel 通るが、答えに使ったモデルの一覧（modelUsage）が無い（CLI の出力の形が変わった場合の試験）
  目印なし（とトークンが無い）は認証の誤り。
呼ばれるたびに FAKE_CORE_LOG へ 1 行：見たトークンの長さと SHA-256 の先頭 8 桁、反映の錠が空いていたか（確かめの間は
道具が錠を握らないことの試験）、引数（トークンは入らない）。
"""
import fcntl, hashlib, json, os, pathlib, subprocess, sys, time

SETTINGS = pathlib.Path(os.environ['FAKE_CORE_SETTINGS'])
LOG = pathlib.Path(os.environ['FAKE_CORE_LOG'])
LOCK = pathlib.Path(os.environ['FAKE_CORE_LOCK'])
OK = {'type': 'result', 'subtype': 'success', 'is_error': False, 'result': '合成：反省会は 12/5 18 時に第 3 講義室で。',
      'modelUsage': {'claude-opus-5': {'inputTokens': 10, 'outputTokens': 20}, 'claude-haiku-4-5-20251001': {'inputTokens': 1}}}


def token_now():
    try:
        tok = json.loads(SETTINGS.read_text(encoding='utf-8')).get('env', {}).get('CLAUDE_CODE_OAUTH_TOKEN')
    except (FileNotFoundError, ValueError):
        return None
    return tok if isinstance(tok, str) else None


def lock_free():
    fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False
    finally:
        os.close(fd)


def main(argv):
    if argv[:4] != ['exec', '-i', 'iyakusai-core', 'claude'] or '-p' not in argv:
        print(f'偽の docker が知らないコマンド: {argv[:3]}', file=sys.stderr)
        return 99
    sys.stdin.read()
    tok = token_now()
    seen = {'length': len(tok), 'sha256': hashlib.sha256(tok.encode()).hexdigest()[:8]} if tok else None
    with open(LOG, 'a', encoding='utf-8') as f:
        f.write(json.dumps({'token': seen, 'lockFree': lock_free(), 'argv': argv[4:]}, ensure_ascii=False) + '\n')
    tok = tok or ''
    if 'nocore' in tok:
        print('Error response from daemon: No such container: iyakusai-core', file=sys.stderr)
        return 1
    if 'echo' in tok:
        print(f'raw output {tok}')
        print(f'error with {tok}', file=sys.stderr)
        return 1
    if 'mutate' in tok:
        data = json.loads(SETTINGS.read_text(encoding='utf-8'))
        data.setdefault('env', {})['OTHER_SETTING'] = 'changed-during-verify'
        tmp = SETTINGS.with_name('.settings-mutate.tmp')
        tmp.write_text(json.dumps(data), encoding='utf-8')
        os.replace(tmp, SETTINGS)
    if 'slow' in tok:
        time.sleep(30)
    if 'hold' in tok:
        # 反映の錠を握る子を残す（アプリの入れ替えが、確かめのあとすぐに始まったつもり）
        code = ('import fcntl, os, sys, time; fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600); '
                'fcntl.flock(fd, fcntl.LOCK_EX); open(sys.argv[3], "w").close(); time.sleep(float(sys.argv[2]))')
        ready = LOG.with_name('hold.ready')
        subprocess.Popen([sys.executable, '-c', code, str(LOCK), os.environ.get('FAKE_CORE_HOLD', '2'), str(ready)],
                         start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if ready.exists():
                break
            time.sleep(0.05)
    if 'nomodel' in tok:
        print(json.dumps({k: v for k, v in OK.items() if k != 'modelUsage'}, ensure_ascii=False))
        return 0
    if 'good' in tok or 'slow' in tok or 'hold' in tok:
        print(json.dumps(OK, ensure_ascii=False))
        return 0
    print(json.dumps({'type': 'result', 'is_error': True, 'result': 'Failed to authenticate. API Error: 401 invalid bearer token',
                      'api_error_status': 401}))
    return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
