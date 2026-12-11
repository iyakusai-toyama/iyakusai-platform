#!/usr/bin/env python3
"""試験用の偽の docker（2026-12-11）。test_ops.py の DeployImageTest と ops/updater/test_app_update.py が、PATH の先頭の
docker からこれを呼ぶ。本物には触らない。

deploy-image.py・rollback-image.py が使うコマンドと、app-release.py の build・check・deploy が使うコマンド（2026-12-11、
ops/updater の試験のために足した：build・inspect -f・image inspect -f）だけを真似る。知らないコマンドは終了コード 99 で止まる。
状態は環境変数 FAKE_DOCKER_STATE の JSON に持つ：
  images     {タグ: {"id": イメージ ID, "revision": ラベルのコミット, "dist": {/app/dist の中のファイル: ハッシュ}}}
  running    動いているコンテナのタグ。running_id はそのイメージ ID、status は running・exited・created
  hooks      {"every"|"stop"|"create"|"start"|"up": [仕掛け, ...]}。compose のフォルダ（今のフォルダ）に対して、
             そのコマンドのあとに行う。every はどのコマンドのあとにも行う。仕掛けは下の apply を見る
  calls      受けたコマンドの記録
  exec_results  仕掛け exec で流したコマンドの終了コードと出力
"""
import hashlib, json, os, pathlib, sqlite3, subprocess, sys

STATE = pathlib.Path(os.environ['FAKE_DOCKER_STATE'])
BACKUP = 'iyakusai-app-20261211T000000Z'


def env_tag(base):
    for line in (base / '.env').read_text().splitlines():
        if line.startswith('IYAKUSAI_APP_TAG='):
            return 'iyakusai-app:' + line.split('=', 1)[1]
    raise SystemExit('.env に IYAKUSAI_APP_TAG が無い')


def apply(state, hook, base):
    if 'sql' in hook:  # 新しい版が起動のときに受信箱の表を変える
        db = sqlite3.connect(base / hook.get('db', 'state/mailbox/mail.sqlite3'))
        db.executescript(hook['sql'])
        db.commit()
        db.close()
    if 'write' in hook:  # ファイルを書く（ほかの作業が config/ や state/ を変える）
        path = base / hook['write']
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(hook['text'])
    if hook.get('relay'):  # 公式LINE の中継が threads.json を書き直す（一時ファイルから rename。thread_map.py と同じ）
        state['relay_count'] = state.get('relay_count', 0) + 1
        folder = base / 'config' / 'line-threads'
        temp = folder / f'.threads.json.{os.getpid()}.tmp'
        temp.write_text(json.dumps({'version': 1, 'generatedAt': state['relay_count'], 'threads': {}}) + '\n')
        os.replace(temp, folder / 'threads.json')
    if 'image_id' in hook:  # 作り直したコンテナが、タグの指すイメージと別のイメージで動く
        state['running_id'] = hook['image_id']
    if 'exec' in hook:  # ほかの道具をこの時点で流す（止めている間に更新の道具の refresh が走る、など）。中で偽の docker を
        # 呼んでも食い違わないよう、状態を書き出してから流し、流したあとに読み直す
        STATE.write_text(json.dumps(state, ensure_ascii=False))
        p = subprocess.run(hook['exec'], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=300)
        state.clear()
        state.update(json.loads(STATE.read_text()))
        state.setdefault('exec_results', []).append({'argv': hook['exec'], 'rc': p.returncode, 'out': (p.stdout + p.stderr)[-4000:]})


def recreate(state, base):
    state['running'] = env_tag(base)
    state['running_id'] = state['images'][state['running']]['id']


def main(argv):
    state = json.loads(STATE.read_text())
    state['calls'].append(argv)
    base = pathlib.Path.cwd()
    out, event = '', None
    if argv[:3] == ['image', 'inspect', '-f'] and 'org.opencontainers.image.revision' in argv[3]:  # app-release.py
        image = state['images'].get(argv[4])
        if image is None:
            print(f'Error: No such image: {argv[4]}', file=sys.stderr)
            return 1
        out = image['revision']
    elif argv == ['inspect', '-f', '{{.Config.Image}}', 'iyakusai-app']:  # app-release.py の今の版
        out = state['running']
    elif argv[:1] == ['build']:  # app-release.py build（-q -f <Dockerfile> --build-arg GIT_COMMIT=<sha> -t <tag> .）
        if not pathlib.Path(argv[argv.index('-f') + 1]).is_file():
            print('Dockerfile が無い', file=sys.stderr)
            return 1
        tag = argv[argv.index('-t') + 1]
        commit = next(a.split('=', 1)[1] for a in argv if a.startswith('GIT_COMMIT='))
        image_id = 'sha256:' + hashlib.sha256(f'{tag} {commit}'.encode()).hexdigest()
        state['images'][tag] = {'id': image_id, 'revision': commit,
                                'dist': {'server/index.js': hashlib.sha256(commit.encode()).hexdigest()}}
        state.setdefault('built', []).append(tag)
        out = image_id
    elif argv[:2] == ['image', 'inspect']:
        image = state['images'].get(argv[2])
        if image is None:
            print(f'Error: No such image: {argv[2]}', file=sys.stderr)
            return 1
        out = json.dumps([{'Id': image['id'], 'Config': {'Labels': {'org.opencontainers.image.revision': image['revision']}}}])
    elif argv == ['inspect', 'iyakusai-app']:
        health = 'healthy' if state['status'] == 'running' else 'starting'
        labels = {'org.opencontainers.image.revision': state['images'][state['running']]['revision']}
        out = json.dumps([{'Config': {'Image': state['running'], 'Labels': labels}, 'Image': state['running_id'],
                           'RestartCount': 0, 'State': {'Status': state['status'], 'Health': {'Status': health}}}])
    elif argv[:3] == ['exec', '-i', 'iyakusai-app']:  # /app/dist のファイルの一覧（渡されるスクリプトは読み捨てる）
        sys.stdin.read()
        out = json.dumps(state['images'][state['running']]['dist'])
    elif argv[:2] == ['exec', 'iyakusai-app'] and argv[-1] == 'dist/server/ops/backup.js':
        folder = base / 'backups' / BACKUP
        folder.mkdir(parents=True, exist_ok=True)
        data = b'backup of state\n'
        (folder / 'state.tar').write_bytes(data)
        manifest = {'files': {'state.tar': {'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}},
                    'counts': {'accounts': 2}}
        (folder / 'manifest.json').write_text(json.dumps(manifest))
        out = f'バックアップを取りました: {BACKUP}'
    elif argv[:1] == ['compose'] and argv[-1] == 'iyakusai-app':
        event = argv[1]
        if event == 'stop':
            state['status'] = 'exited'
        elif event == 'create':
            recreate(state, base)
            state['status'] = 'created'
        elif event == 'start':
            state['status'] = 'running'
        elif event == 'up':
            recreate(state, base)
            state['status'] = 'running'
        else:
            print(f'偽の docker が知らないコマンド: {argv}', file=sys.stderr)
            return 99
    else:
        print(f'偽の docker が知らないコマンド: {argv}', file=sys.stderr)
        return 99
    for hook in state['hooks'].get(event, []) if event else []:
        apply(state, hook, base)
    for hook in state['hooks'].get('every', []):
        apply(state, hook, base)
    STATE.write_text(json.dumps(state, ensure_ascii=False))
    print(out)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
