#!/usr/bin/env python3
"""統合アプリを画面のボタンで更新する、ホスト側の道具（2026-12-11）。取り決めは docs/contracts/app-update.md（app-update v1）。

本番の利用者（アプリの compose のフォルダの持ち主）の systemd が流す。標準ライブラリだけで動く。

  python3 app_update.py refresh   新しい版の一覧（state/updates/available.json）を書く。
                                  反映の錠か、この道具の実行の錠が取れないときは見送る。画面の［今すぐ確かめる］が置いた
                                  確認の依頼（state/updates/refresh.json）があれば、先に受け取って消す（取り決め §13）
  python3 app_update.py run       アプリが書いた依頼（state/updates/request.json）を受け取り、main の先頭へ更新する。
                                  始めと、1 件終えるたびに request.json を読み直し、残っていれば続けて処理する
  python3 app_update.py prune [--dry-run]
                                  古いキット（~/app-updates/<日付>-<SHA 12 桁>/）を片付ける（refresh の最後にも毎回する。
                                  取り決め §15）。--dry-run は消すもの・残すものと理由を出すだけ

あとから足した働き（ファイルの version は 1 のまま。古い側は知らないキーを無視する。働きは available.json の
true のキーで申告し、アプリはそれを見てボタンを出す。取り決めの §12）
  - 2026-12-11 確認の依頼 refresh.json（画面の［今すぐ確かめる］）。refreshRequests（§13）
  - 2026-12-11 依頼の取り上げを、request.json を自分だけの名前へ rename する 1 回の操作にした。アプリの取り消し
    （request.json を消す）とどちらか一方だけが成功する。cancellable（§14）
  - 2026-12-11 古いキットの片付け（ホストの中だけ。申告なし。§15）

置き場所。本番では反映の道具（app-release.py・iyakusai_paths.py）と同じフォルダに置く。家の中の場所は iyakusai_paths.py が決める。
  依頼・状態・一覧   ~/app/state/updates/            コンテナの /data/updates/。アプリと分け合う
  記録              ~/.iyakusai/app-updates/        コンテナから書けない。history.jsonl・runs/<回>/・repo.git・run.lock
  キット            ~/app-updates/<日付>-<SHA 12 桁>/  src.tar.gz と app-release.py の成果物（plan.json・rollback.json など）

決まり（取り決めの §4〜§6）
  - 出すのは、自分で取った origin/main の先頭で、その commit の CI（.github/workflows/ci.yml の push の実行）が
    completed・success で、今の版より新しいものだけ。依頼の commit が先頭と違えば断る。
  - 依頼の文字列はパスやコマンドに使わない。commit は形と「先頭と同じ」を確かめたあと、git が返した値だけを使う。
  - state/ に書く（消す）のは、反映の錠（compose のフォルダの .iyakusai-app-deploy.lock。deploy-image.py が握る）を
    握っている間だけ。入れ替え（app-release.py deploy）を流している間は何も書かない。
  - state/updates/ はフォルダの fd を通して扱い、リンクをたどらない（コンテナは state/ の中を自由に書けるため）。
"""
import argparse, contextlib, datetime, fcntl, hashlib, json, os, pathlib, re, secrets, shutil, signal, stat, subprocess, sys
import time, traceback, urllib.request

HERE = pathlib.Path(__file__).resolve().parent
# 本番では iyakusai_paths.py が同じフォルダにある。リポジトリでは ops/vps/ にある
for _folder in (HERE, HERE.parent / 'vps'):
    if (_folder / 'iyakusai_paths.py').is_file():
        sys.path.insert(0, str(_folder))
        break
import iyakusai_paths  # noqa: E402

REPO = 'iyakusai-toyama/iyakusai-platform'
GIT_URL = f'https://github.com/{REPO}.git'
API_URL = 'https://api.github.com'
BRANCH = 'main'
# CI はこの workflow のファイルの、main への push の実行の結論で見る（ジョブ名は見ない）
CI_WORKFLOW = '.github/workflows/ci.yml'
# 反映の包み。本番ではこの道具と同じフォルダ（ホストの道具の置き場）にある
RELEASE = HERE / 'app-release.py'
CONTAINER = 'iyakusai-app'
# deploy-image.py・rollback-image.py が compose のフォルダで flock する錠（名前を変えるときは 3 本とも）
DEPLOY_LOCK = '.iyakusai-app-deploy.lock'
# available.json の注意に使う：物品画面と Service Worker
RENTAL_PATHS = ('app/src/rental-web/',)
SW_PATHS = ('app/src/pwa/sw.js', 'app/src/server/pwa/')

WAIT_INTERVAL = 600          # 議事録が処理中のとき見直す間隔（秒）
WAIT_MAX = 6 * 3600          # 待つ上限（秒）。超えたら failed
LOCK_WAIT = 3 * 3600         # state/ に書く前に、ほかの反映が終わるのを待つ上限（秒）
RUN_LOCK_WAIT = 1800         # run が、refresh などほかの回が終わるのを待つ上限（秒）
STOP_LOCK_WAIT = 60          # 止められたときに最後の状態を書くための待ち（秒）
BUILD_TIMEOUT = 2 * 3600
DEPLOY_ATTEMPTS = 3          # 入れ替えの直前に議事録の処理が始まって戻されたとき、待ち直す回数
MAX_REQUESTS_PER_RUN = 20
MAX_REQUEST_BYTES = 16 * 1024
# 画面の［今すぐ確かめる］（取り決め §13）：アプリが置く確認の依頼。中身は信じず、あることだけを使う
REFRESH_REQUEST = 'refresh.json'
REFRESH_GAP = 60             # 直前の確認からこれより短ければ、GitHub に問い合わせない（秒。アプリも 1 分に 1 回まで）
REFRESH_LOCK_WAIT = 15 * 60  # 確認の依頼を消す前に、入れ替えが終わるのを待つ上限（秒。超えたら残して次に起こされたとき）
MAX_AVAILABLE_BYTES = 1024 * 1024
MAX_CHANGES = 200
# キットの片付け（取り決め §15）。今の版のキット・その戻し先のキット・新しく触った順に直近 KEEP_KITS 個（今の版と
# 戻し先も数に入る）・KIT_MIN_AGE より新しく触ったキットを残す。キットの名前の形（make_kit が作る
# <日付>-<SHA 12 桁>[-<番号>]）の実フォルダだけが対象
KEEP_KITS = 3
KIT_MIN_AGE = 24 * 3600      # 秒
KIT_RE = re.compile(r'(\d{8})-([0-9a-f]{12})(?:-\d{1,4})?')
MAX_PLAN_BYTES = 8 * 1024 * 1024  # キットの plan.json（動いているファイルのハッシュの一覧を含む）

UNFINISHED = ('accepted', 'waiting', 'building', 'deploying')
FINISHED = ('done', 'failed', 'refused')
ID_RE = re.compile(r'[0-9a-f]{32}')
COMMIT_RE = re.compile(r'[0-9a-f]{40}')
TAG_RE = re.compile(r'iyakusai-app:[A-Za-z0-9][A-Za-z0-9._-]{1,120}')
TIME_RE = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})')
MERGE_RE = re.compile(r'Merge pull request #(\d+) from \S+')
SQUASH_RE = re.compile(r'(.+) \(#(\d+)\)')
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class Stop(Exception):
    """この回を続けられない（理由は利用者に見せてよい日本語）。"""


class Interrupted(Exception):
    """systemd などに止められた。"""


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def duration_text(seconds):
    if seconds >= 3600 and seconds % 3600 == 0:
        return f'{int(seconds // 3600)} 時間'
    if seconds >= 60:
        return f'{int(seconds // 60)} 分'
    return f'{seconds:g} 秒'


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


@contextlib.contextmanager
def flocked(path, wait):
    """path を排他で握る。wait 秒まで待つ（0 は待たない）。握れたら True、握れなければ False を渡す。"""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        deadline = time.monotonic() + wait
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                got = True
                break
            except BlockingIOError:
                left = deadline - time.monotonic()
                if left <= 0:
                    got = False
                    break
                time.sleep(min(2.0, max(0.05, left)))
        yield got
    finally:
        os.close(fd)


# ---- state/updates/（アプリと分け合うフォルダ） ----

def open_updates(state_dir, create):
    """state/updates/ のフォルダの fd を返す（無くて create でなければ None）。リンクや別の持ち主のものなら止める。"""
    try:
        sfd = os.open(state_dir, DIR_FLAGS)
    except OSError as e:
        raise Stop(f'アプリの state フォルダを開けません（{e.strerror}）') from e
    try:
        try:
            fd = os.open('updates', DIR_FLAGS, dir_fd=sfd)
        except FileNotFoundError:
            if not create:
                return None
            os.mkdir('updates', 0o700, dir_fd=sfd)
            fd = os.open('updates', DIR_FLAGS, dir_fd=sfd)
        except OSError as e:  # リンク（ELOOP）・ファイル（ENOTDIR）
            raise Stop('state/updates がフォルダではありません（リンクなど）。担当者が確かめてください') from e
    finally:
        os.close(sfd)
    st = os.fstat(fd)
    if st.st_uid != os.getuid():
        os.close(fd)
        raise Stop('state/updates の持ち主が、この道具を流している利用者と違います')
    if stat.S_IMODE(st.st_mode) != 0o700:
        os.fchmod(fd, 0o700)
    return fd


def write_json_at(dfd, name, obj):
    """フォルダの中に、同じフォルダの一時ファイル → rename で書く（0600）。"""
    data = (json.dumps(obj, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    tmp = f'.{name}.{os.getpid()}.{secrets.token_hex(4)}.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dfd)
    try:
        try:
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp, dir_fd=dfd)
        raise


def read_at(dfd, name, limit):
    """(中身, 問題) を返す。無ければ (None, None)。リンク・普通のファイルでない・大きすぎるときは問題に理由。"""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dfd)
    except FileNotFoundError:
        return None, None
    except OSError:
        return b'', 'ファイルではありません（リンクなど）'
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return b'', 'ファイルではありません'
        data = os.read(fd, limit + 1)
        if len(data) > limit:
            return data[:limit], f'{limit} バイトより大きい'
        return data, None
    finally:
        os.close(fd)


# ---- 依頼の形 ----

def parse_request(raw):
    """依頼を確かめて (依頼, None) か (None, 理由) を返す。知らないキーは使わない（無視する）。"""
    try:
        obj = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        return None, 'JSON として読めません'
    if not isinstance(obj, dict):
        return None, 'JSON のオブジェクトではありません'
    version = obj.get('version')
    if type(version) is not int or version != 1:
        return None, 'version が 1 ではありません'
    rid = obj.get('id')
    if not isinstance(rid, str) or not ID_RE.fullmatch(rid):
        return None, 'id が 32 桁の 16 進ではありません'
    if obj.get('kind') != 'update':
        return None, 'kind が update ではありません'
    commit = obj.get('commit')
    if not isinstance(commit, str) or not COMMIT_RE.fullmatch(commit):
        return None, 'commit が 40 桁の 16 進（小文字）ではありません'
    at = obj.get('requestedAt')
    if not isinstance(at, str) or len(at) > 64 or not TIME_RE.fullmatch(at):
        return None, 'requestedAt が ISO の時刻ではありません'
    by = obj.get('requestedBy')
    if not isinstance(by, dict):
        return None, 'requestedBy がありません'
    uid, name = by.get('userId'), by.get('name')
    if not isinstance(uid, str) or not 0 < len(uid) <= 200 or not isinstance(name, str) or len(name) > 200:
        return None, 'requestedBy の userId・name の形が違います'
    return {'id': rid, 'commit': commit, 'requestedAt': at, 'requestedBy': {'userId': uid, 'name': name}}, None


def loose_fields(raw):
    """形の違う依頼から、状態と記録に写せるもの（形の合う id と、文字列の requestedBy）だけを拾う。"""
    rid, by = None, {'userId': '', 'name': ''}
    try:
        obj = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        return rid, by
    if isinstance(obj, dict):
        if isinstance(obj.get('id'), str) and ID_RE.fullmatch(obj['id']):
            rid = obj['id']
        b = obj.get('requestedBy')
        if isinstance(b, dict):
            by = {k: b[k][:200] if isinstance(b.get(k), str) else '' for k in ('userId', 'name')}
    return rid, by


# ---- git（家の外の bare clone）と GitHub ----

def run_cmd(args, timeout=120, cwd=None):
    p = subprocess.run(args, capture_output=True, encoding='utf-8', errors='replace', timeout=timeout, cwd=cwd,
                       stdin=subprocess.DEVNULL, env=dict(os.environ, GIT_TERMINAL_PROMPT='0'))
    return p


class Updater:
    def __init__(self, args, paths, out):
        self.home = pathlib.Path(paths['IY_HOME'])
        self.app = pathlib.Path(paths['IY_APP'])
        self.state = self.app / 'state'
        self.deploy_lock = self.app / DEPLOY_LOCK
        self.record = self.home / '.iyakusai' / 'app-updates'
        self.repo = self.record / 'repo.git'
        self.run_lock = self.record / 'run.lock'
        self.history = self.record / 'history.jsonl'
        self.kits = self.home / 'app-updates'
        self.git_url = args.git_url
        self.api_url = args.api_url.rstrip('/')
        self.release_tool = pathlib.Path(args.release)
        self.wait_interval = args.wait_interval
        self.wait_max = args.wait_max
        self.refresh_lock_wait = args.refresh_lock_wait
        self.out = out
        self.run_dir = None
        self.deploying = False
        self.stop_requested = False
        self.record.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.record, 0o700)

    # -- 記録 --
    def log(self, message):
        line = f'{now_iso()} {message}'
        self.out(line)
        if self.run_dir:
            with open(self.run_dir / 'log.txt', 'a', encoding='utf-8') as f:
                f.write(line + '\n')

    def new_run_dir(self):
        runs = self.record / 'runs'
        runs.mkdir(exist_ok=True, mode=0o700)
        d = runs / f'{datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")}-{secrets.token_hex(3)}'
        d.mkdir(mode=0o700)
        return d

    def append_history(self, entry):
        fd = os.open(self.history, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.write(fd, (json.dumps(entry, ensure_ascii=False) + '\n').encode('utf-8'))
        finally:
            os.close(fd)

    def seen(self, request_id):
        try:
            lines = self.history.read_text(encoding='utf-8').splitlines()
        except FileNotFoundError:
            return False
        for line in lines:
            with contextlib.suppress(ValueError):
                if json.loads(line).get('requestId') == request_id:
                    return True
        return False

    # -- git --
    def git(self, *args, timeout=300):
        return run_cmd(['git', f'--git-dir={self.repo}', *args], timeout=timeout)

    def fetch(self):
        """origin/main を取る。取れたら True。"""
        if not (self.repo / 'HEAD').is_file():
            p = run_cmd(['git', 'init', '--bare', '-q', str(self.repo)])
            if p.returncode:
                self.log(f'git init に失敗: {p.stderr[-500:]}')
                return False
        p = self.git('fetch', '--quiet', '--no-tags', '--no-recurse-submodules', self.git_url,
                     f'+refs/heads/{BRANCH}:refs/remotes/origin/{BRANCH}', timeout=900)
        if p.returncode:
            self.log(f'git fetch に失敗: {p.stderr[-500:]}')
            return False
        return True

    def main_head(self):
        p = self.git('rev-parse', '--verify', '--quiet', f'refs/remotes/origin/{BRANCH}^{{commit}}')
        head = p.stdout.strip()
        return head if p.returncode == 0 and COMMIT_RE.fullmatch(head) else None

    def has_commit(self, commit):
        return self.git('cat-file', '-e', f'{commit}^{{commit}}').returncode == 0

    def is_ancestor(self, older, newer):
        p = self.git('merge-base', '--is-ancestor', older, newer)
        if p.returncode not in (0, 1):
            raise Stop(f'git merge-base に失敗しました: {p.stderr[-300:]}')
        return p.returncode == 0

    def changed(self, base, head, paths):
        p = self.git('diff', '--name-only', base, head, '--', *paths)
        if p.returncode:
            raise Stop(f'git diff に失敗しました: {p.stderr[-300:]}')
        return bool(p.stdout.strip())

    def changes(self, base, head):
        p = self.git('log', '--first-parent', f'--max-count={MAX_CHANGES}', '--format=%H%x1f%s%x1f%b%x1e', f'{base}..{head}')
        if p.returncode:
            raise Stop(f'git log に失敗しました: {p.stderr[-300:]}')
        return parse_changes(p.stdout)

    def committed_at(self, commit):
        return self.git('log', '-1', '--format=%cI', commit).stdout.strip()

    # -- GitHub の Actions --
    def ci_state(self, commit):
        """その commit の、main への push で動いた CI の実行の状態：success・pending・failure・unknown。"""
        url = (f'{self.api_url}/repos/{REPO}/actions/runs?head_sha={commit}&event=push&branch={BRANCH}&per_page=100')
        req = urllib.request.Request(url, headers={'Accept': 'application/vnd.github+json',
                                                   'X-GitHub-Api-Version': '2022-11-28',
                                                   'User-Agent': 'iyakusai-app-updater'})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read(8 << 20))
        except Exception as e:  # noqa: BLE001 つながらない・回数の上限・形の違う答えは、どれも「分からない」
            self.log(f'GitHub の Actions を読めませんでした: {type(e).__name__}: {e}')
            return 'unknown'
        return pick_ci_state(data, commit)

    # -- docker --
    def current(self):
        """動いているアプリの版 {'tag','commit'} と健康（healthy など）。読めなければ空の文字列。"""
        p = run_cmd(['docker', 'inspect', CONTAINER], timeout=120)
        try:
            c = json.loads(p.stdout)[0] if p.returncode == 0 else None
        except (ValueError, IndexError):
            c = None
        if not isinstance(c, dict):
            self.log(f'docker inspect {CONTAINER} を読めませんでした: {p.stderr[-300:]}')
            return {'tag': '', 'commit': ''}, ''
        cfg = c.get('Config') or {}
        tag = cfg.get('Image') or ''
        rev = str((cfg.get('Labels') or {}).get('org.opencontainers.image.revision', '')).lower()
        health = ((c.get('State') or {}).get('Health') or {}).get('Status', '')
        return {'tag': tag if TAG_RE.fullmatch(tag) else '', 'commit': rev if COMMIT_RE.fullmatch(rev) else ''}, health

    # -- 判定 --
    def judge(self, cur, head, ci):
        """main の先頭 head を今の版 cur の次に出してよいか。(よいか, 出せない理由)"""
        if not cur['tag']:
            return False, '動いているアプリの版を読めません（アプリが止まっているなど）。担当者が確かめてください。'
        if not cur['commit']:
            return False, '今の版のコミットが分かりません（手で作った版など）。担当者に頼んでください。'
        if cur['commit'] == head:
            return False, '今の版が main の先頭と同じです（新しい変更はありません）。'
        if not self.has_commit(cur['commit']):
            return False, '今の版のコミットが main の履歴にありません。担当者に頼んでください。'
        if self.is_ancestor(head, cur['commit']):
            return False, 'main の先頭が今の版より古いので出せません。'
        if not self.is_ancestor(cur['commit'], head):
            return False, '今の版が main の流れにありません（別の枝から入れた版など）。担当者に頼んでください。'
        if ci == 'pending':
            return False, 'main の先頭の CI（自動の試験）がまだ終わっていません。終わってから押してください。'
        if ci == 'failure':
            return False, 'main の先頭の CI（自動の試験）が通っていないので出せません。'
        if ci != 'success':
            return False, 'main の先頭の CI（自動の試験）の結果を GitHub から読めませんでした。しばらくしてから確かめてください。'
        return True, ''

    # -- available.json --
    def compute_available(self):
        """新しい版の一覧を作る（state/ には書かない）。main をまだ一度も取れていなければ None。"""
        fetched = self.fetch()
        head = self.main_head()
        if head is None:
            return None
        cur, _ = self.current()
        ci = self.ci_state(head)
        ok, why = self.judge(cur, head, ci)
        if not fetched:
            ok, why = False, 'GitHub から main を取れませんでした（前に取った main を出しています）。しばらくしてから確かめてください。'
        changes, rental, sw = [], False, False
        if cur['commit'] and cur['commit'] != head and self.has_commit(cur['commit']) and self.is_ancestor(cur['commit'], head):
            changes = self.changes(cur['commit'], head)
            rental = self.changed(cur['commit'], head, RENTAL_PATHS)
            sw = self.changed(cur['commit'], head, SW_PATHS)
        return {'version': 1, 'checkedAt': now_iso(), 'current': cur,
                'main': {'commit': head, 'committedAt': self.committed_at(head), 'ci': ci},
                'updatable': ok, 'reason': '' if ok else why, 'changes': changes,
                'rentalChanged': rental, 'swChanged': sw,
                # この道具は画面の［今すぐ確かめる］（refresh.json）を受け取る（§13）。無い一覧の家では、画面はボタンを出さない
                'refreshRequests': True,
                # この道具は依頼を rename で取り上げる＝アプリは、まだ取り上げていない依頼を取り消してよい（§14）。
                # 無い一覧の家（この働きより前の道具）では、画面は取り消しを出さない
                'cancellable': True}

    def refresh_available(self):
        """一覧を作り、反映の錠が待たずに取れたときだけ書く。見た main の先頭を返す（取れなければ None）。"""
        available = self.compute_available()
        if available is None:
            self.log('main をまだ取れていないので、一覧は書きません')
            return None
        with flocked(self.deploy_lock, 0) as got:
            if not got:
                self.log('反映の錠が取れない（入れ替えの途中）ので、一覧の書き込みを見送りました')
                return available['main']['commit']
            fd = open_updates(self.state, create=True)
            try:
                write_json_at(fd, 'available.json', available)
            finally:
                os.close(fd)
        self.log(f'一覧を書きました: 今 {available["current"]["tag"] or "（不明）"} / main {available["main"]["commit"][:12]}'
                 f' / CI {available["main"]["ci"]} / 更新{"できる" if available["updatable"] else "できない"}')
        return available['main']['commit']

    # -- status.json --
    def write_status(self, status, wait):
        with flocked(self.deploy_lock, wait) as got:
            if not got:
                raise Stop('ほかの反映が終わらないので、状態を書けませんでした')
            fd = open_updates(self.state, create=True)
            try:
                write_json_at(fd, 'status.json', status)
            finally:
                os.close(fd)

    def resolve_stale(self, wait):
        """終わっていない状態が残っているのに、動いている回が無い（ホストの再起動など）→ failed にしてアプリを待たせない。
        実行の錠を握っているときだけ呼ぶ。"""
        cur, _ = self.current()
        with flocked(self.deploy_lock, wait) as got:
            if not got:
                return
            fd = open_updates(self.state, create=False)
            if fd is None:
                return
            try:
                raw, problem = read_at(fd, 'status.json', 1 << 20)
                try:
                    status = json.loads(raw) if raw and not problem else None
                except ValueError:
                    status = None
                if not isinstance(status, dict) or status.get('phase') not in UNFINISHED:
                    return
                was = status.get('phase')
                now = now_iso()
                status.update(phase='failed', updatedAt=now, finishedAt=now,
                              message=f'前の回が途中で終わりました（ホストの再起動など）。今の版は {cur["tag"] or "不明"} です。'
                                      '担当者が確かめてから押し直してください。')
                write_json_at(fd, 'status.json', status)
            finally:
                os.close(fd)
        self.log(f'途中で終わっていた回（{was}）を failed にしました')
        self.append_history({'version': 1, 'requestId': status.get('requestId'), 'decision': 'accepted', 'phase': 'failed',
                             'message': status['message'], 'stale': was, 'from': status.get('from'),
                             'to': status.get('to'), 'current': cur, 'finishedAt': now})

    # -- 依頼の受け取り --
    def take_request(self):
        """request.json を 1 つ受け取る。無ければ None。反映の錠を握って、取り上げる → 写す → 状態を書く → 取り上げたものを消す。

        取り上げは、request.json を自分だけの名前（. で始まる）へ rename する 1 回の操作でする（2026-12-11 から）。
        アプリの取り消しは request.json を消す 1 回の操作なので、同じ名前に対してどちらか一方だけが成功する：道具が先なら
        取り消しは「見つからない」で断られ、アプリが先なら道具は何も見つけない（取り決めの §14）。それより前の道具は
        読んでから消していたので、その間に消されると落ちて、状態が accepted のまま残った（だから cancellable を書かない）。"""
        cur, _ = self.current()
        with flocked(self.deploy_lock, LOCK_WAIT) as got:
            if not got:
                raise Stop('ほかの反映が終わらないので、依頼を受け取れませんでした')
            fd = open_updates(self.state, create=False)
            if fd is None:
                return None
            try:
                taken = f'.request.json.taken-{secrets.token_hex(4)}'
                try:
                    # リンクやフォルダでも、名前ごと動かす（先はたどらない）。中身は動かしたあとの名前で読む
                    os.rename('request.json', taken, src_dir_fd=fd, dst_dir_fd=fd)
                except FileNotFoundError:
                    return None  # 依頼が無い（まだ書かれていない・アプリが取り消した）
                raw, problem = read_at(fd, taken, MAX_REQUEST_BYTES)
                if raw is None:  # 取り上げた名前はアプリが触らないので、ここへは来ない
                    return None
                self.run_dir = self.new_run_dir()
                copy = self.run_dir / 'request.json'
                copy.write_bytes(raw)
                copy.chmod(0o600)
                request = None
                if problem is None:
                    request, problem = parse_request(raw)
                if request and self.seen(request['id']):
                    request, problem = None, 'この依頼の ID は前に受け取っています'
                now = now_iso()
                if request:
                    job = Job(request, cur, now, raw)
                    job.status.update(phase='accepted', message='依頼を受け付けました。main の先頭か・CI・今の版と比べて確かめています。')
                else:
                    rid, by = loose_fields(raw)
                    job = Job({'id': rid, 'commit': None, 'requestedAt': None, 'requestedBy': by}, cur, now, raw)
                    job.status.update(phase='refused', finishedAt=now,
                                      message=f'依頼の形が正しくないので断りました（{problem}）。画面を読み直してから押し直してください。')
                    job.problem = problem
                write_json_at(fd, 'status.json', job.status)
                try:
                    os.unlink(taken, dir_fd=fd)
                except OSError as e:  # フォルダなど。取り上げた名前（. で始まる）のまま残す。次の回もアプリも拾わない
                    self.log(f'取り上げた依頼を消せないので、{taken} のまま残しました（{e.strerror}）')
            finally:
                os.close(fd)
        self.log(f'依頼を受け取りました: {job.status["requestId"]} commit {job.request["commit"]}'
                 f'（{job.request["requestedBy"]["name"]}）')
        self.log(f'状態: {job.status["phase"]}: {job.status["message"]}')
        return job

    def set_phase(self, job, phase, message, wait=LOCK_WAIT):
        now = now_iso()
        job.status.update(phase=phase, message=message, updatedAt=now)
        if phase in FINISHED:
            job.status['finishedAt'] = now
        self.write_status(job.status, wait)
        self.log(f'状態: {phase}: {message}')

    def release(self, name, *args, timeout=None):
        """app-release.py を流し、出力を回のフォルダに残す。終了コードを返す。"""
        log = self.run_dir / f'release-{name}.log'
        with open(log, 'ab') as f:
            f.write(f'--- {now_iso()} app-release.py {" ".join(args)}\n'.encode('utf-8'))
            f.flush()
            p = subprocess.run([sys.executable, '-B', str(self.release_tool), *args], stdout=f, stderr=subprocess.STDOUT,
                               stdin=subprocess.DEVNULL, timeout=timeout, cwd=self.home)
        self.log(f'app-release.py {args[0]} → 終了コード {p.returncode}')
        return p.returncode

    # -- 1 件の処理 --
    def process(self, job):
        if job.status['phase'] == 'refused':
            self.finish(job)
            return
        try:
            phase, message = self.update(job)
            wait = LOCK_WAIT
        except Interrupted:
            wait = STOP_LOCK_WAIT
            if job.deploy_started:  # 入れ替えは最後まで流したが、そのあとの確かめの前に止められた
                phase, message = 'failed', 'ホストの停止などで、入れ替えのあとの確かめの前に止まりました。今の版を担当者が確かめてください。'
            else:
                phase, message = 'failed', 'ホストの停止などで更新を取りやめました。本番は変わっていません。'
        except Exception as e:  # noqa: BLE001 どんな失敗でも、最後の状態は必ず書く
            self.log('思わぬ失敗:\n' + traceback.format_exc())
            wait = LOCK_WAIT
            if job.deploy_started:
                phase, message = 'failed', '入れ替えのあとで思わぬ失敗がありました。今の版を担当者が確かめてください。'
            elif isinstance(e, Stop):
                phase, message = 'failed', f'{e}。本番は変わっていません。'
            else:
                phase, message = 'failed', '思わぬ失敗で更新を止めました。本番は変わっていません（記録を担当者が確かめてください）。'
        try:
            self.set_phase(job, phase, message, wait)
        except Stop as e:
            self.log(f'最後の状態を書けませんでした: {e}（次の回が failed にします）')
        self.finish(job)
        if not self.stop_requested:
            with contextlib.suppress(Stop):
                self.refresh_available()

    def finish(self, job):
        s = job.status
        entry = {'version': 1, 'requestId': s['requestId'], 'receivedAt': s['startedAt'], 'request': job.request_record(),
                 'decision': 'refused' if s['phase'] == 'refused' else 'accepted', 'phase': s['phase'], 'message': s['message'],
                 'from': s['from'], 'to': s['to'], 'tag': (s['to'] or {}).get('tag'), 'kit': str(job.kit) if job.kit else None,
                 'runDir': str(self.run_dir), 'startedAt': s['startedAt'], 'finishedAt': s.get('finishedAt') or now_iso()}
        (self.run_dir / 'result.json').write_text(json.dumps(entry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        self.append_history(entry)
        self.log(f'終わり: {s["phase"]}: {s["message"]}')
        self.run_dir = None

    def update(self, job):
        """判定 → 待つ → 作る → 入れ替える。最後の (phase, message) を返す。"""
        cur = job.status['from']
        if not self.fetch():
            return 'failed', 'GitHub から main を取れませんでした。しばらくしてから押し直してください。本番は変わっていません。'
        head = self.main_head()
        if head is None or job.request['commit'] != head:
            return 'refused', 'main に新しい変更が入っていて、押したときの版は先頭ではありません。画面を読み直してから押し直してください。'
        ci = self.ci_state(head)
        ok, why = self.judge(cur, head, ci)
        if not ok:
            return 'refused', why
        tag = f'iyakusai-app:auto-{datetime.date.today().strftime("%Y%m%d")}-{head[:12]}'
        job.status['to'] = {'tag': tag, 'commit': head}
        self.log(f'判定を通りました: {cur["tag"]} → {tag}（CI {ci}）')
        deadline = time.monotonic() + self.wait_max
        for _ in range(DEPLOY_ATTEMPTS):
            stopped = self.wait_idle(job, cur['tag'], head, deadline)
            if stopped:
                return stopped
            if job.kit is None:
                if not self.fetch():
                    return 'failed', 'GitHub から main を取れませんでした。しばらくしてから押し直してください。本番は変わっていません。'
                if self.main_head() != head:
                    return 'refused', 'main に新しい変更が入ったので出しません。画面を読み直してから押し直してください。本番は変わっていません。'
                job.kit = self.make_kit(head)
                sha = sha256(job.kit / 'src.tar.gz')
                self.log(f'キット {job.kit}（src.tar.gz {sha}）')
                self.set_phase(job, 'building', '新しい版を作っています（10 分ほどかかります）。この間もアプリは使えます。')
                try:
                    rc = self.release('build', 'build', '--kit', str(job.kit), '--commit', head, '--tag', tag,
                                      '--src-sha256', sha, timeout=BUILD_TIMEOUT)
                except subprocess.TimeoutExpired:
                    return 'failed', f'新しい版を {duration_text(BUILD_TIMEOUT)}で作り終えられませんでした。本番は変わっていません。'
                if rc != 0:
                    return 'failed', '新しい版を作れませんでした。本番は変わっていません（記録を担当者が確かめてください）。'
                # 作っている間に議事録の処理が始まっていないか（メモリが少ないので、作る前後で確かめる）
                stopped = self.wait_idle(job, cur['tag'], head, deadline)
                if stopped:
                    return stopped
            self.set_phase(job, 'deploying', '入れ替えています。アプリが 1〜2 分止まります。')
            # ここから app-release.py deploy が戻るまで、state/ には何も書かない（deploy-image.py が止めている間の state/ を比べる）
            job.deploy_started = True
            self.deploying = True
            try:
                rc = self.release('deploy', 'deploy', '--kit', str(job.kit), '--commit', head, '--tag', tag,
                                  '--expect', cur['tag'])
            finally:
                self.deploying = False
            if self.stop_requested:
                self.log('入れ替えを最後まで流しました（止めるよう言われていたので、このあとは続けません）')
            if rc == 3:
                job.deploy_started = False
                if self.stop_requested:
                    raise Interrupted()
                self.log('入れ替えの直前に議事録の処理が始まったので、待ち直します（本番は変わっていません）')
                continue
            return self.deploy_outcome(rc, job.kit, cur, tag, head)
        return 'failed', '入れ替えの直前に議事録の処理が何度も始まったので、更新を止めました。本番は変わっていません。'

    def deploy_outcome(self, rc, kit, cur, tag, head):
        now, health = self.current()
        if rc == 0:
            if now['tag'] == tag and now['commit'] == head:
                return 'done', f'{tag} に更新しました。'
            return 'failed', '入れ替えは終わりましたが、動いている版が想定と違います。担当者が確かめてください。'
        if rc == 2:
            return 'failed', 'ほかの反映が先に入っていたので止めました。この更新では本番は変わっていません。'
        if rc == 4:
            return 'failed', '入れ替えの前の確かめで止まりました。本番は変わっていません（記録を担当者が確かめてください）。'
        if (kit / 'rollback.json').exists():
            return 'failed', '入れ替えのあとの確かめで外れたので、自動で前の版に戻りました。'
        if now['tag'] == cur['tag'] and health == 'healthy':
            return 'failed', '入れ替えの前に止まりました。動いているのは前の版のままです（記録を担当者が確かめてください）。'
        return 'failed', '入れ替えに失敗し、前の版に戻ったかを確かめられませんでした。すぐに担当者が確かめてください。'

    def wait_idle(self, job, expect, head, deadline):
        """議事録の処理中・録音の送信途中が無くなるまで待つ（app-release.py check と同じ確かめ）。
        反映の錠は握らない。通れば None、やめるなら (phase, message)。"""
        while True:
            rc = self.release('check', 'check', '--expect', expect, timeout=600)
            if rc == 0:
                return None
            if rc == 2:
                return 'failed', 'ほかの反映が先に入り、今の版が変わりました。画面を読み直してから押し直してください。この更新では本番は変わっていません。'
            if rc != 3:
                return 'failed', '本番の確かめ（app-release.py check）が失敗したので止めました。本番は変わっていません。'
            left = deadline - time.monotonic()
            if left <= 0:
                return 'failed', (f'議事録の処理か録音の送信が {duration_text(self.wait_max)}待っても終わらなかったので、更新を止めました。'
                                  '本番は変わっていません。')
            if job.status['phase'] != 'waiting':
                self.set_phase(job, 'waiting', f'議事録の処理中か録音の送信途中です。終わるのを待っています（{duration_text(self.wait_interval)}ごとに確かめ、'
                                                f'最長 {duration_text(self.wait_max)}）。')
            time.sleep(min(self.wait_interval, left))
            seen = self.refresh_available()
            if seen is not None and seen != head:
                return 'refused', '待っている間に main に新しい変更が入りました。画面を読み直してから押し直してください。本番は変わっていません。'

    def make_kit(self, head):
        self.kits.mkdir(exist_ok=True, mode=0o700)
        base = f'{datetime.date.today().strftime("%Y%m%d")}-{head[:12]}'
        kit, n = self.kits / base, 2
        while kit.exists():
            kit, n = self.kits / f'{base}-{n}', n + 1
        kit.mkdir(mode=0o700)
        p = self.git('archive', '--format=tar.gz', '-o', str(kit / 'src.tar.gz'), head, timeout=600)
        if p.returncode:
            raise Stop(f'git archive に失敗しました: {p.stderr[-300:]}')
        return kit

    # -- 入口 --
    def run(self):
        with flocked(self.run_lock, RUN_LOCK_WAIT) as got:
            if not got:
                self.log('ほかの回が終わらないので、依頼はその回に任せます')
                return 0
            self.resolve_stale(LOCK_WAIT)
            for _ in range(MAX_REQUESTS_PER_RUN):
                job = self.take_request()
                if job is None:
                    return 0
                self.process(job)
                if self.stop_requested:
                    self.log('止められたので、ここで終わります（残りの依頼は次の回）')
                    return 0
            self.log(f'依頼が {MAX_REQUESTS_PER_RUN} 件続いたので、この回は止めます（残りは次の回）')
        return 0

    # -- 確認の依頼（§13） --
    def take_refresh_request(self):
        """画面の［今すぐ確かめる］が置いた refresh.json を受け取って消す。無ければ None。
        あれば、直前の確認（available.json の checkedAt）から REFRESH_GAP 秒たったか（True／False）を返す。
        中身は信じない（記録に名前を写すだけ）。消すのは反映の錠を握っている間だけ（入れ替えの最中の state/ を変えない）。"""
        try:
            sfd = os.open(self.state, DIR_FLAGS)
        except OSError:
            return None
        try:  # 錠を取る前の、読むだけの下見（無ければ錠を取らない）
            os.stat(f'updates/{REFRESH_REQUEST}', dir_fd=sfd, follow_symlinks=False)
        except OSError:
            return None
        finally:
            os.close(sfd)
        with flocked(self.deploy_lock, self.refresh_lock_wait) as got:
            if not got:
                raise Stop('入れ替えが終わらないので、確認の依頼を受け取れませんでした（残して、次に起こされたときに受け取ります）')
            fd = open_updates(self.state, create=False)
            if fd is None:
                return None
            try:
                raw, problem = read_at(fd, REFRESH_REQUEST, MAX_REQUEST_BYTES)
                if raw is None:
                    return None
                try:
                    os.unlink(REFRESH_REQUEST, dir_fd=fd)
                except OSError:  # フォルダなど。消せないものは名前を変えてよける（path ユニットが起こし続けないように）
                    os.rename(REFRESH_REQUEST, f'.{REFRESH_REQUEST}.rejected-{secrets.token_hex(4)}', src_dir_fd=fd, dst_dir_fd=fd)
                checked, _ = read_at(fd, 'available.json', MAX_AVAILABLE_BYTES)
            finally:
                os.close(fd)
        _, by = loose_fields(raw) if problem is None else (None, {'name': ''})
        name = re.sub(r'[\x00-\x1f\x7f-\x9f\u2028\u2029]', ' ', by['name'])[:60].strip()  # 記録の行を崩さない
        self.log(f'画面から確認の依頼を受け取りました（{name or "名前は読めません"}）')
        last = None
        with contextlib.suppress(ValueError, TypeError, AttributeError, KeyError):
            last = datetime.datetime.fromisoformat(json.loads(checked)['checkedAt'].replace('Z', '+00:00')).timestamp()
        return last is None or time.time() - last >= REFRESH_GAP

    def refresh(self):
        due = self.take_refresh_request()
        if due is False:
            self.log(f'{REFRESH_GAP} 秒以内に確かめたばかりなので、GitHub には問い合わせません')
            return 0
        with flocked(self.run_lock, 0) as got:
            if not got:
                self.log('更新の回が動いているので、一覧の書き込みを見送りました')
                return 0
            self.resolve_stale(0)
            self.refresh_available()
            self.prune_quietly()
        return 0

    # -- キットの片付け（§15） --
    def prune_quietly(self):
        """refresh の最後の片付け。失敗しても一覧の結果は変えない（記録に残すだけ）。"""
        try:
            self.prune(dry_run=False)
        except Exception:  # noqa: BLE001 片付けの失敗で refresh を失敗にしない
            self.log('キットの片付けで思わぬ失敗（キットは残っています）:\n' + traceback.format_exc())

    def prune_command(self, dry_run):
        """python3 app_update.py prune [--dry-run]。消すのは、更新の回が動いていないときだけ。"""
        if dry_run:
            self.prune(dry_run=True)
            return 0
        with flocked(self.run_lock, 0) as got:
            if not got:
                self.log('更新の回が動いているので、キットの片付けを見送りました')
                return 0
            self.prune(dry_run=False)
        return 0

    def plan_prune(self, kfd, cur_tag, now):
        """~/app-updates/ の中身を見て [(名前, 消すか, 理由)] を返す（何も変えない）。kfd は開いたキットの置き場。"""
        uid = os.getuid()
        kits, others = [], []
        for name in sorted(os.listdir(kfd)):
            m = KIT_RE.fullmatch(name)
            try:
                st = os.stat(name, dir_fd=kfd, follow_symlinks=False)
            except OSError:
                continue
            if not m or not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
                others.append((name, False, 'この道具のキットではない（名前の形・リンク・持ち主）'))
                continue
            tag, baseline = self.kit_plan(kfd, name)
            tags = {f'iyakusai-app:auto-{m[1]}-{m[2]}'} | ({tag} if tag else set())
            kits.append({'name': name, 'mtime': st.st_mtime, 'tags': tags, 'baseline': baseline})
        running = [k for k in kits if cur_tag in k['tags']]
        targets = {k['baseline'] for k in running if k['baseline']}
        recent = {k['name'] for k in sorted(kits, key=lambda k: (k['mtime'], k['name']), reverse=True)[:KEEP_KITS]}
        plan = []
        for k in kits:
            if cur_tag in k['tags']:
                why = 'いま動いている版のキット（戻すときの rollback-image.py がある）'
            elif k['tags'] & targets:
                why = 'いま動いている版の戻し先の版のキット'
            elif k['name'] in recent:
                why = f'直近 {KEEP_KITS} 個のキット'
            elif now - k['mtime'] < KIT_MIN_AGE:
                why = f'{duration_text(KIT_MIN_AGE)}以内に触ったキット'
            else:
                why = None
            plan.append((k['name'], why is None, why or '古いキット'))
        return plan + others

    def kit_plan(self, kfd, name):
        """キットの plan.json の (tag, baseline)。無い・読めない・形が違う値は None。リンクはたどらない。"""
        try:
            fd = os.open(name, DIR_FLAGS, dir_fd=kfd)
        except OSError:
            return None, None
        try:
            raw, problem = read_at(fd, 'plan.json', MAX_PLAN_BYTES)
        finally:
            os.close(fd)
        try:
            plan = json.loads(raw) if raw and not problem else None
        except ValueError:
            plan = None
        if not isinstance(plan, dict):
            return None, None
        pick = lambda v: v if isinstance(v, str) and TAG_RE.fullmatch(v) else None  # noqa: E731
        return pick(plan.get('tag')), pick(plan.get('baseline'))

    def prune(self, dry_run):
        """古いキットを片付ける（取り決め §15）。今の版が読めない・置き場がリンクなど・反映の錠が取れない、なら何もしない。
        docker のイメージ・記録（history.jsonl・runs/）・アプリの控え（backups/）には触らない。"""
        try:
            st = os.lstat(self.kits)
        except FileNotFoundError:
            return
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            self.log(f'{self.kits} がこの利用者のフォルダではない（リンクなど）ので、キットは片付けません')
            return
        lock = contextlib.nullcontext(True) if dry_run else flocked(self.deploy_lock, 0)
        with lock as got:
            if not got:  # 入れ替えの途中か、キットの rollback-image.py を手で流している途中
                self.log('反映の錠が取れない（入れ替えか戻しの途中）ので、キットの片付けを見送りました')
                return
            # 今の版は錠を握ってから読む（錠の外で読むと、その間の反映や戻しで変わった版で計画しうる）
            cur, _ = self.current()
            if not cur['tag']:
                self.log('今の版を読めないので、キットは片付けません')
                return
            kfd = os.open(self.kits, DIR_FLAGS)
            try:
                now = time.time()
                plan = self.plan_prune(kfd, cur['tag'], now)
                for name, remove, why in plan:
                    if dry_run:
                        self.out(f'{"消す" if remove else "残す"} {name}（{why}）')
                    elif remove:
                        self.remove_kit(kfd, name, cur['tag'], now)
            finally:
                os.close(kfd)
        if dry_run:
            self.out(f'（--dry-run：何も消していません。今の版 {cur["tag"]}）')

    def remove_kit(self, kfd, name, cur_tag, now):
        """キットを 1 つ消して、片付けの記録（pruned.jsonl）に 1 行残す。消す直前にもう一度、実フォルダか確かめる。"""
        try:
            st = os.stat(name, dir_fd=kfd, follow_symlinks=False)
            if not stat.S_ISDIR(st.st_mode):
                return
            tag, _ = self.kit_plan(kfd, name)
            size = kit_bytes(kfd, name)
            if sys.version_info >= (3, 11):
                shutil.rmtree(name, dir_fd=kfd)  # 中のリンクはたどらない（fd を通して消す）
            else:
                shutil.rmtree(self.kits / name)
        except OSError as e:
            self.log(f'キット {name} を消せませんでした（{e.strerror or e}）。残っています')
            return
        entry = {'version': 1, 'at': now_iso(), 'kit': name, 'tag': tag, 'bytes': size,
                 'modifiedAt': datetime.datetime.fromtimestamp(st.st_mtime, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                 'current': cur_tag}
        fd = os.open(self.record / 'pruned.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.write(fd, (json.dumps(entry, ensure_ascii=False) + '\n').encode('utf-8'))
        finally:
            os.close(fd)
        self.log(f'古いキット {name} を片付けました（{size} バイト）')


def kit_bytes(kfd, name):
    """キットの中のファイルの大きさの合計（リンクはたどらない）。"""
    total = 0
    for _, _, files, dfd in os.fwalk(name, dir_fd=kfd):
        for f in files:
            with contextlib.suppress(OSError):
                total += os.stat(f, dir_fd=dfd, follow_symlinks=False).st_size
    return total


class Job:
    def __init__(self, request, cur, now, raw):
        self.request = request
        self.raw = raw
        self.problem = None
        self.kit = None
        self.deploy_started = False
        self.status = {'version': 1, 'requestId': request['id'], 'phase': 'accepted', 'message': '', 'from': cur, 'to': None,
                       'requestedBy': request['requestedBy'], 'startedAt': now, 'updatedAt': now, 'finishedAt': None}

    def request_record(self):
        if self.problem is None:
            return {'version': 1, 'kind': 'update', **self.request}
        return {'raw': self.raw[:2000].decode('utf-8', errors='replace'), 'problem': self.problem}


def pick_ci_state(data, commit):
    """Actions の実行の一覧から、CI_WORKFLOW の main への push の実行で、いちばん新しいものの状態を返す。"""
    runs = data.get('workflow_runs') if isinstance(data, dict) else None
    if not isinstance(runs, list):
        return 'unknown'
    mine = [r for r in runs if isinstance(r, dict) and r.get('head_sha') == commit and r.get('event') == 'push'
            and r.get('head_branch') == BRANCH and str(r.get('path', '')).split('@', 1)[0] == CI_WORKFLOW]
    if not mine:
        return 'unknown'
    latest = max(mine, key=lambda r: (str(r.get('created_at', '')), r.get('run_number') or 0, r.get('run_attempt') or 0))
    if latest.get('status') != 'completed':
        return 'pending'
    return 'success' if latest.get('conclusion') == 'success' else 'failure'


def parse_changes(text):
    """git log --first-parent の出力（%H・%s・%b を 0x1f、記録を 0x1e で区切る）を、PR 番号と題の一覧にする。"""
    items = []
    for record in text.split('\x1e'):
        record = record.lstrip('\r\n')
        if not record.strip():
            continue
        commit, subject, body = (record.split('\x1f') + ['', ''])[:3]
        subject = subject.strip()
        m = MERGE_RE.match(subject)
        if m:
            pr = int(m[1])
            title = next((line.strip() for line in body.splitlines() if line.strip()), subject)
        else:
            m = SQUASH_RE.fullmatch(subject)
            pr, title = (int(m[2]), m[1].strip()) if m else (None, subject)
        items.append({'commit': commit.strip(), 'pr': pr, 'title': title[:300]})
    return items


def main(argv=None, out=print, resolve=iyakusai_paths.resolve):
    ap = argparse.ArgumentParser(description='統合アプリを画面のボタンで更新する（ホスト側）')
    ap.add_argument('command', choices=['run', 'refresh', 'prune'])
    ap.add_argument('--dry-run', action='store_true', help='prune：消すもの・残すものと理由を出すだけ（何も消さない）')
    ap.add_argument('--release', default=str(RELEASE), help='app-release.py の場所（既定はこの道具と同じフォルダ）')
    ap.add_argument('--git-url', default=GIT_URL, help=argparse.SUPPRESS)
    ap.add_argument('--api-url', default=API_URL, help=argparse.SUPPRESS)
    ap.add_argument('--wait-interval', type=float, default=WAIT_INTERVAL, help=argparse.SUPPRESS)
    ap.add_argument('--wait-max', type=float, default=WAIT_MAX, help=argparse.SUPPRESS)
    ap.add_argument('--refresh-lock-wait', type=float, default=REFRESH_LOCK_WAIT, help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    try:
        paths = resolve()
    except iyakusai_paths.LayoutError as e:
        out(f'止めました: {e}')
        return 4
    try:
        updater = Updater(a, paths, out)
    except OSError as e:
        out(f'止めました: 記録のフォルダを用意できません（{e}）')
        return 4

    def on_term(signum, frame):
        updater.stop_requested = True
        if updater.deploying:
            # deploy-image.py を途中で殺さない（systemd の KillMode=mixed で、子には届かない）。終わってから記録に残す
            return
        raise Interrupted()

    if a.command == 'run':
        signal.signal(signal.SIGTERM, on_term)
    try:
        if a.command == 'run':
            return updater.run()
        if a.command == 'prune':
            return updater.prune_command(a.dry_run)
        return updater.refresh()
    except Stop as e:
        updater.log(f'止めました: {e}')
        return 3
    except Interrupted:
        updater.log('止められました')
        return 3


if __name__ == '__main__':
    sys.exit(main())
