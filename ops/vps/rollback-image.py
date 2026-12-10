# 必要なときだけ：deploy-image.py で切り替えた版から、直前の版(plan.json の baseline)へアプリだけ戻す。
# 今の版・.env・compose が deploy-image.py の結果どおりのときだけ動く(後続の反映を上書きしない)。データは戻さない。
# この版はデータの形を変えないので、戻しても台帳・受信箱・アカウントはそのまま使える。
# Usage (app host, compose owner): python3 rollback-image.py
import pathlib, subprocess, json, hashlib, fcntl, os, time
R = pathlib.Path(__file__).resolve().parent; P = json.loads((R / 'plan.json').read_text()); B = pathlib.Path(P['base']); os.chdir(B)
lock = (B / '.iyakusai-app-deploy.lock').open('a'); fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
def run(args):
    p = subprocess.run(args, text=True, capture_output=True)
    if p.returncode: raise RuntimeError('コマンドが失敗しました ' + str(args[:4]) + ' ' + p.stderr[-1500:] + p.stdout[-1500:])
    return p.stdout.strip()
def inspect(): return json.loads(run(['docker', 'inspect', 'iyakusai-app']))[0]
c = inspect(); assert c['Config']['Image'] == P['tag'], '動いている版がこのキットの版ではありません(あとの反映の上から戻さないでください)'
assert sha(B / 'compose.yaml') == P['composeHash'], '反映のあとで compose.yaml が変わっています'
raw = (B / '.env').read_bytes(); new = ('IYAKUSAI_APP_TAG=' + P['tag'].split(':', 1)[1]).encode(); old = ('IYAKUSAI_APP_TAG=' + P['baseline'].split(':', 1)[1]).encode()
assert raw.splitlines().count(new) == 1 and sha(R / '.env.before') == P['envHash']
assert raw == b''.join(new + line[len(old):] if line.rstrip(b'\r\n') == old else line for line in (R / '.env.before').read_bytes().splitlines(keepends=True)), '.env が、反映のときから版名以外も変わっています'
(B / '.env').write_bytes((R / '.env.before').read_bytes()); run(['docker', 'compose', 'up', '-d', '--no-deps', 'iyakusai-app'])
for _ in range(45):
    c = inspect()
    if c['Config']['Image'] == P['baseline'] and c['State'].get('Health', {}).get('Status') == 'healthy': break
    time.sleep(1)
else: raise RuntimeError('戻したあと、アプリが正常(healthy)になりませんでした')
(R / 'rollback.json').write_text(json.dumps({'image': P['baseline'], 'dataRestored': False, 'restarts': c['RestartCount']}, indent=2) + '\n'); print('元の版に戻しました:', P['baseline'])
