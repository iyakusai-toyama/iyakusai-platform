#!/usr/bin/env python3
"""統合アプリの反映の包み（2026-11-10）。毎回手で書いていた build.sh・deploy.sh の代わり。家やフォルダを直書きしない。

本番の利用者で流す。置き場所は iyakusai_paths.py が家の中の形から決める。反映そのものは deploy-image.py・rollback-image.py
（同じフォルダにある、ハッシュを固定した道具）がする。この包みは、その前の確かめと、道具をキットへ写すことだけをする。
正本はリポジトリの ops/vps/（2026-12-11 から）。ホストへ置くのは承認のあと。

キット＝反映ごとのフォルダ（例 ~/line-tags-app-20261110/）。src.tar.gz（main を git archive したもの）を入れておく。

  python3 app-release.py build  --kit DIR --commit SHA --tag iyakusai-app:<tag> --src-sha256 HEX
      src.tar.gz の SHA を照らす → build-src/ に展開 → docker build → イメージの revision が SHA と同じか確かめる。
      本番には触らない。キットに commit.txt・build.log を残す。
  python3 app-release.py check  --expect iyakusai-app:<今の版>
      読むだけ：本番の版が --expect と同じか、議事録の処理待ち・処理中（AI の案を含む）が 0 か、録音の送信途中が 0 か。
  python3 app-release.py deploy --kit DIR --commit SHA --tag iyakusai-app:<tag> --expect iyakusai-app:<今の版>
      check と同じ確かめ → イメージがあるか → deploy-image.py・rollback-image.py をキットへ写す（ハッシュを照らす）
      → キットの deploy-image.py <アプリのフォルダ> <tag> <commit>。戻すときは python3 <キット>/rollback-image.py。
終了コード：0 済み・通った、2 本番の版が違う、3 議事録が処理中か送信途中、4 前提の不足（イメージが無い・道具のハッシュ違いなど）。
"""
import argparse, hashlib, json, pathlib, re, shutil, sqlite3, subprocess, sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import iyakusai_paths  # noqa: E402

# キットへ写す反映の道具と、その SHA-256。道具が知らないうちに変わっていたら写さずに止める（自分で自分を書き換えない歯止め）。
# 道具を直したら、同じ PR でここも直す（test_ops.py がリポジトリの道具のハッシュと一致するかを確かめる）。
# deploy-image.py：2026-12-11 に、足される表を名前を問わず許す・threads.json を比べから外す・イメージ ID の照合（前は 9ffa89ba…）
TOOLS = {
    'deploy-image.py': '31bf3f348c7f08a7c44ae24678a5ecc385609a096078fdd560ce273c536ccdd8',
    'rollback-image.py': 'f2a45c1b952d153400ef5a7d41afe5eadd91d2689833d944fdc799856dd6a413',
}
TAG_RE = re.compile(r'iyakusai-app:[A-Za-z0-9][A-Za-z0-9._-]{1,120}')
COMMIT_RE = re.compile(r'[0-9a-f]{40}')
BUSY_STAGES = ('transcribe_wait', 'transcribe_run', 'summarize_wait', 'summarize_run')


class Stop(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def run(args, cwd=None):
    p = subprocess.run(args, cwd=cwd, text=True, capture_output=True)
    if p.returncode:
        raise Stop(4, f'コマンドが失敗しました {args[:4]}: {(p.stderr or p.stdout)[-1500:]}')
    return p.stdout.strip()


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def current_image():
    return run(['docker', 'inspect', '-f', '{{.Config.Image}}', 'iyakusai-app'])


def busy_count(db_path):
    """議事録の処理待ち・処理中と、AI の案の処理中・下書きの会議での待ちの数（読むだけで開く）。"""
    db = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    try:
        q = ','.join('?' * len(BUSY_STAGES))
        m = db.execute(f'select count(*) from meetings where stage in ({q})', BUSY_STAGES).fetchone()[0]
        # AI の案は、処理中のものと、下書きの会議で待っているものだけ。確定した会議の待ちは処理役が拾わないので、数えると
        # 永久に止まる（2026-11-23 に 1 件。アプリは 11/24 の版から確定のときに取りやめる）
        s = db.execute("select count(*) from meeting_suggestions where status='run' or (status='wait' and meeting_id in "
                       "(select id from meetings where stage='draft'))").fetchone()[0]
        return m + s
    finally:
        db.close()


def uploading_count(audio_dir):
    d = pathlib.Path(audio_dir)
    return sum(1 for p in d.iterdir() if '.uploading' in p.name) if d.is_dir() else 0


def preflight(paths, expect, out):
    if not TAG_RE.fullmatch(expect):
        raise Stop(4, f'--expect の形が違う: {expect}')
    now = current_image()
    busy = busy_count(paths['IY_MINUTES_DB'])
    up = uploading_count(paths['IY_MINUTES_AUDIO'])
    out(f'配置: {paths["IY_LAYOUT"]}（{paths["IY_USER"]}・アプリ {paths["IY_APP"]}）')
    out(f'本番の版: {now}')
    out(f'議事録の処理待ち・処理中（AI の案を含む）: {busy} / 録音の送信途中: {up}')
    if now != expect:
        raise Stop(2, f'本番の版が想定（{expect}）と違う。ほかの反映が先に入っていないか確かめる')
    if busy or up:
        raise Stop(3, '議事録が処理中か送信途中。終わってから流し直す')
    return now


def check_kit(kit):
    kit = pathlib.Path(kit).resolve()
    if not kit.is_dir():
        raise Stop(4, f'キットのフォルダが無い: {kit}')
    return kit


def cmd_build(a, paths, out):
    kit = check_kit(a.kit)
    if not TAG_RE.fullmatch(a.tag) or not COMMIT_RE.fullmatch(a.commit):
        raise Stop(4, '--tag は iyakusai-app:<tag>、--commit は 40 桁の SHA')
    src = kit / 'src.tar.gz'
    if not src.is_file():
        raise Stop(4, f'{src} が無い（main を git archive して置く）')
    got = sha256(src)
    if got != a.src_sha256.lower():
        raise Stop(4, f'src.tar.gz の SHA が違う（{got}）')
    build = kit / 'build-src'
    if build.exists():
        shutil.rmtree(build)
    build.mkdir()
    run(['tar', '-xzf', str(src), '-C', str(build)])
    (kit / 'commit.txt').write_text(a.commit + '\n')
    log = run(['docker', 'build', '-q', '-f', 'deploy/unified/Dockerfile', '--build-arg', f'GIT_COMMIT={a.commit}',
               '-t', a.tag, '.'], cwd=build / 'app')
    (kit / 'build.log').write_text(log + '\n')
    rev = run(['docker', 'image', 'inspect', '-f', '{{ index .Config.Labels "org.opencontainers.image.revision" }}', a.tag])
    if rev != a.commit:
        raise Stop(4, f'イメージの revision（{rev}）が --commit と違う')
    out(f'作った: {a.tag}（{log}）revision {rev}')
    return 0


def cmd_check(a, paths, out):
    preflight(paths, a.expect, out)
    out('通った（本番は変えていない）')
    return 0


def cmd_deploy(a, paths, out):
    kit = check_kit(a.kit)
    if not TAG_RE.fullmatch(a.tag) or not COMMIT_RE.fullmatch(a.commit):
        raise Stop(4, '--tag は iyakusai-app:<tag>、--commit は 40 桁の SHA')
    if a.tag == a.expect:
        raise Stop(4, '--tag が今の版と同じ')
    preflight(paths, a.expect, out)
    rev = run(['docker', 'image', 'inspect', '-f', '{{ index .Config.Labels "org.opencontainers.image.revision" }}', a.tag])
    if rev != a.commit:
        raise Stop(4, f'イメージ {a.tag} の revision（{rev}）が --commit と違う')
    for name, want in TOOLS.items():
        src = HERE / name
        if sha256(src) != want:
            raise Stop(4, f'{src} のハッシュが固定の値と違う（道具を変えたなら TOOLS も直す）')
        dst = kit / name
        if dst.exists() and sha256(dst) != want:
            raise Stop(4, f'キットの {name} が固定の道具と違う。別の反映の道具を上書きしない')
        if not dst.exists():
            shutil.copy2(src, dst)
    out(f'反映: {a.expect} → {a.tag}')
    p = subprocess.run([sys.executable, str(kit / 'deploy-image.py'), paths['IY_APP'], a.tag, a.commit], cwd=kit)
    if p.returncode == 0:
        out(f'戻すとき: python3 {kit / "rollback-image.py"}')
    return p.returncode


def main(argv=None, out=print, resolve=iyakusai_paths.resolve):
    ap = argparse.ArgumentParser(description='統合アプリの反映の包み')
    sub = ap.add_subparsers(dest='cmd', required=True)
    b = sub.add_parser('build')
    b.add_argument('--kit', required=True)
    b.add_argument('--commit', required=True)
    b.add_argument('--tag', required=True)
    b.add_argument('--src-sha256', required=True)
    c = sub.add_parser('check')
    c.add_argument('--expect', required=True)
    d = sub.add_parser('deploy')
    d.add_argument('--kit', required=True)
    d.add_argument('--commit', required=True)
    d.add_argument('--tag', required=True)
    d.add_argument('--expect', required=True)
    a = ap.parse_args(argv)
    try:
        paths = resolve()
        return {'build': cmd_build, 'check': cmd_check, 'deploy': cmd_deploy}[a.cmd](a, paths, out)
    except iyakusai_paths.LayoutError as e:
        out(f'止めました: {e}')
        return 4
    except Stop as e:
        out(f'止めました: {e}')
        return e.code


if __name__ == '__main__':
    sys.exit(main())
