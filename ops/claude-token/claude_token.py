#!/usr/bin/env python3
"""Bot の AI（Claude）の長期トークンを、統合アプリの画面から入れ替えるホスト側の道具（2026-12-11）。
取り決めは docs/contracts/claude-token.md（claude-token v1）。

本番の利用者の systemd が流す。標準ライブラリと openssl の CLI だけで動く（docker は docker exec で使う）。

  python3 claude_token.py run             アプリが書いた依頼（state/claude-token/request.json）を受け取り、
                                          開いて・控えて・書いて・確かめ、通らなければ前の設定へ戻す。
                                          前の回の残り（途中で終わった回・届けられなかった状態）も片付け、
                                          最後に申告（host.json）を書き直す。path ユニットと毎時の timer が流す
  python3 claude_token.py keygen [--rotate]
                                          包むための鍵を作り（あれば使う。--rotate は作り直す）、申告を置く
  python3 claude_token.py check [--verify]
                                          読むだけ。鍵・申告・設定のキー名・今のトークンの長さと指紋・控え。
                                          --verify は試しの問い合わせもする（設定は変えない）
  python3 claude_token.py undo            1 世代の控え（previous.json）と今の設定を入れ替え、試しの問い合わせの結果を出す
  python3 claude_token.py retire          申告（host.json）を消し、待っている依頼を取り下げる（画面からこの機能が消える）

置き場所（家の中の場所は iyakusai_paths.py が決める）
  依頼・状態・申告   ~/app/state/claude-token/          コンテナの /data/claude-token/。アプリと分け合う
  秘密鍵            ~/secrets/host/claude-token-intake.pem   コンテナにマウントしない。バックアップの外
  Bot の設定        ~/.iyakusai/claude-bot/settings.json     env.CLAUDE_CODE_OAUTH_TOKEN だけを替える
  記録              ~/.iyakusai/claude-token/          history.jsonl・previous.json（1 世代の控え）・attempt.json・
                                                       pending-status.json・run.lock

決まり（取り決めの §5〜§10）
  - トークンは state/ に書かない。依頼の暗号文は取り上げたらすぐ消す。記録・出力・状態に出すのは長さと
    SHA-256 の先頭 8 桁まで（出す前に sk-ant- で始まる文字列を伏せる）。外のコマンドの出力は状態に入れない。
  - state/ に書く（消す・rename する）のは、反映の錠（compose のフォルダの .iyakusai-app-deploy.lock。
    deploy-image.py が待たずに握る）を待たずに握れたときだけ。取れなければ見送り、間を置いて試し直す。
    確かめの問い合わせの間は握らない。
  - 確かめが通らなければ前の設定へ戻す。戻す前に、設定がまだ自分の書いたものか確かめる（違えば上書きしない）。
  - Bot の設定に ANTHROPIC_* か .credentials.json があれば止める（別の接続先・別のログインで確かめが通ってしまう）。
"""
import argparse, base64, binascii, contextlib, datetime, fcntl, hashlib, json, os, pathlib, re, secrets, signal, stat
import subprocess, sys, time, traceback

HERE = pathlib.Path(__file__).resolve().parent
# 本番では iyakusai_paths.py が同じフォルダにある。リポジトリでは ops/vps/ にある
for _folder in (HERE, HERE.parent / 'vps'):
    if (_folder / 'iyakusai_paths.py').is_file():
        sys.path.insert(0, str(_folder))
        break
import iyakusai_paths  # noqa: E402

FOLDER = 'claude-token'                      # state/ の下
KEY_NAME = 'claude-token-intake.pem'         # ~/secrets/host/ の下
TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'
CORE = 'iyakusai-core'
# deploy-image.py・rollback-image.py・app_update.py が compose のフォルダで flock する錠（名前を変えるときは全部）
DEPLOY_LOCK = '.iyakusai-app-deploy.lock'
KEY_BITS = 3072
# トークンの形（取り決め §6。アプリの CLAUDE_TOKEN_LIMITS と同じ）。RSA-OAEP-SHA256 は 3072 bit で 318 バイトまで包める
MIN_TOKEN_LENGTH = 40
MAX_TOKEN_LENGTH = 300
TOKEN_RE = re.compile(r'[\x21-\x7e]+')
MAX_REQUEST_BYTES = 16 * 1024
MAX_SEALED = 1024
MAX_SETTINGS_BYTES = 1024 * 1024
REQUEST_TTL = 30 * 60        # これより古い依頼は当てない（秒）
REQUEST_SKEW = 5 * 60        # これより先の時刻の依頼も当てない（秒）
LOCK_RETRY = 5.0             # 反映の錠が取れないとき、試し直す間隔（秒）
LOCK_PATIENCE = 20 * 60      # 依頼の取り上げ・終わりの状態の書き込みで、試し直す長さ（秒）
VERIFY_TIMEOUT = 240         # 試しの問い合わせの時間切れ（秒）
MAX_REQUESTS_PER_RUN = 10
# 試しの問い合わせ。道具を使わせない（claude_token.py の verify と同じ）。中身は合成の短い文
DENIED_TOOLS = ('Bash,Edit,MultiEdit,Write,NotebookEdit,Read,Glob,Grep,LS,WebFetch,WebSearch,Task,Agent,Skill,'
                'ToolSearch,Monitor,TodoWrite,BashOutput,KillShell,SlashCommand,ExitPlanMode,EnterPlanMode')
VERIFY_PROMPT = '「反省会は12月5日18時、第3講義室」を1行で言い換えて。'

UNFINISHED = ('accepted', 'verifying')
FINISHED = ('done', 'failed', 'refused')
ID_RE = re.compile(r'[0-9a-f]{32}')
HEX64_RE = re.compile(r'[0-9a-f]{64}')
SHA8_RE = re.compile(r'[0-9a-f]{8}')
B64_RE = re.compile(r'[A-Za-z0-9+/]+={0,2}')
TIME_RE = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})')
MODEL_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,79}')
SECRET_RE = re.compile(r'sk-ant-[A-Za-z0-9_\-]+')
CONTROLS_RE = re.compile(r'[\x00-\x1f\x7f-\x9f\u2028\u2029]')
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
# 開く（取り決め §6）。OAEP と MGF1 のハッシュはどちらも SHA-256（Node の publicEncrypt の oaepHash と同じ）
OPEN_OPTS = ('-pkeyopt', 'rsa_padding_mode:oaep', '-pkeyopt', 'rsa_oaep_md:sha256', '-pkeyopt', 'rsa_mgf1_md:sha256')


class Stop(Exception):
    """この回を続けられない（理由は利用者に見せてよい日本語）。"""


class Refuse(Exception):
    """依頼を断る（理由は利用者に見せてよい日本語）。Bot の設定は変えていない。"""


class Interrupted(Exception):
    """systemd などに止められた。"""


class OpenError(Exception):
    """包んだトークンを開けない（中身は出さない）。"""


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(token):
    """トークンについて外に出してよいもの：長さと SHA-256 の先頭 8 桁。"""
    return {'length': len(token), 'sha256': sha256_hex(token.encode('utf-8'))[:8]}


def mask(text):
    """出す前に、トークンらしい文字列を伏せる（念のため。トークンそのものは出さない作りにしてある）。"""
    return SECRET_RE.sub('sk-ant-…（伏せた）', text)


def one_line(text, limit):
    return CONTROLS_RE.sub(' ', text)[:limit].strip()


def token_problem(token):
    """トークンの形（取り決め §6）。問題が無ければ None。"""
    if not MIN_TOKEN_LENGTH <= len(token) <= MAX_TOKEN_LENGTH or not TOKEN_RE.fullmatch(token):
        return f'{MIN_TOKEN_LENGTH}〜{MAX_TOKEN_LENGTH} 文字の、空白の無い英数字と記号ではありません'
    return None


@contextlib.contextmanager
def try_lock(path):
    """path を待たずに排他で握る。握れたら True、握れなければ False を渡す（握れなくても待たない）。"""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            got = True
        except BlockingIOError:
            got = False
        yield got
    finally:
        os.close(fd)


# ---- フォルダの fd を通した読み書き（app_update.py と同じ作り） ----

def open_dir_at(parent, name, create, mode=0o700):
    """parent（パス）の下の name のフォルダの fd を返す（無くて create でなければ None）。リンクや別の持ち主なら止める。"""
    try:
        pfd = os.open(parent, DIR_FLAGS)
    except OSError as e:
        raise Stop(f'{pathlib.Path(parent).name} のフォルダを開けません（{e.strerror}）') from e
    try:
        try:
            fd = os.open(name, DIR_FLAGS, dir_fd=pfd)
        except FileNotFoundError:
            if not create:
                return None
            os.mkdir(name, mode, dir_fd=pfd)
            fd = os.open(name, DIR_FLAGS, dir_fd=pfd)
        except OSError as e:  # リンク（ELOOP）・ファイル（ENOTDIR）
            raise Stop(f'{name} がフォルダではありません（リンクなど）。担当者が確認してください') from e
    finally:
        os.close(pfd)
    st = os.fstat(fd)
    if st.st_uid != os.getuid():
        os.close(fd)
        raise Stop(f'{name} の持ち主が、この道具を流している利用者と違います')
    if stat.S_IMODE(st.st_mode) != mode:
        os.fchmod(fd, mode)
    return fd


def write_at(dfd, name, data):
    """フォルダの中に、同じフォルダの一時ファイル（0600）→ rename で書く。"""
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
    os.fsync(dfd)


def json_bytes(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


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
            return b'', f'{limit} バイトより大きい'
        return data, None
    finally:
        os.close(fd)


def unlink_at(dfd, name):
    with contextlib.suppress(FileNotFoundError):
        os.unlink(name, dir_fd=dfd)


# ---- 依頼の形 ----

def parse_time(value):
    try:
        t = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return t if t.tzinfo else None


def parse_request(raw, now):
    """依頼を確かめて (依頼, None) か (None, 理由) を返す。知らないキーは使わない（無視する）。"""
    try:
        obj = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        return None, 'JSON として読めません'
    if not isinstance(obj, dict):
        return None, 'JSON のオブジェクトではありません'
    if type(obj.get('version')) is not int or obj['version'] != 1:
        return None, 'version が 1 ではありません'
    rid = obj.get('id')
    if not isinstance(rid, str) or not ID_RE.fullmatch(rid):
        return None, 'id が 32 桁の 16 進ではありません'
    if obj.get('kind') != 'replace':
        return None, 'kind が replace ではありません'
    fp = obj.get('keyFingerprint')
    if not isinstance(fp, str) or not HEX64_RE.fullmatch(fp):
        return None, 'keyFingerprint が 64 桁の 16 進ではありません'
    sealed = obj.get('sealed')
    if not isinstance(sealed, str) or not 0 < len(sealed) <= MAX_SEALED or not B64_RE.fullmatch(sealed):
        return None, 'sealed が base64 ではありません'
    tok = obj.get('token')
    if (not isinstance(tok, dict) or type(tok.get('length')) is not int
            or not MIN_TOKEN_LENGTH <= tok['length'] <= MAX_TOKEN_LENGTH
            or not isinstance(tok.get('sha256'), str) or not SHA8_RE.fullmatch(tok['sha256'])):
        return None, 'token の長さと指紋の形が違います'
    at = obj.get('requestedAt')
    if not isinstance(at, str) or len(at) > 64 or not TIME_RE.fullmatch(at) or parse_time(at) is None:
        return None, 'requestedAt が ISO の時刻ではありません'
    by = obj.get('requestedBy')
    if not isinstance(by, dict):
        return None, 'requestedBy がありません'
    uid, name = by.get('userId'), by.get('name')
    if not isinstance(uid, str) or not 0 < len(uid) <= 200 or not isinstance(name, str) or len(name) > 200:
        return None, 'requestedBy の userId・name の形が違います'
    req = {'id': rid, 'keyFingerprint': fp, 'sealed': sealed, 'token': {'length': tok['length'], 'sha256': tok['sha256']},
           'requestedAt': at, 'requestedBy': {'userId': one_line(uid, 200), 'name': one_line(name, 200)}}
    age = (now - parse_time(at)).total_seconds()
    if age > REQUEST_TTL:
        return req, f'依頼から {REQUEST_TTL // 60} 分以上たっていたので当てませんでした。画面から貼り直してください'
    if age < -REQUEST_SKEW:
        return req, '依頼の時刻が先すぎるので当てませんでした'
    return req, None


def loose_fields(raw):
    """形の違う依頼から、状態と記録に写せるもの（形の合う id と、文字列の requestedBy）だけを拾う。暗号文は拾わない。"""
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
            by = {k: one_line(b[k], 200) if isinstance(b.get(k), str) else '' for k in ('userId', 'name')}
    return rid, by


# ---- 鍵と openssl ----

def openssl(args, data=None, timeout=60):
    """openssl を流して (終了コード, 標準出力のバイト列) を返す。標準エラーは読まない（中身を出さない）。"""
    p = subprocess.run(['openssl', *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                       timeout=timeout, stdin=None if data is not None else subprocess.DEVNULL)
    return p.returncode, p.stdout


def public_key(key_path):
    """秘密鍵から (公開鍵の PEM, 指紋) を返す。指紋は SPKI の DER の SHA-256（取り決め §3）。"""
    rc, pem = openssl(['pkey', '-in', str(key_path), '-pubout'])
    rc2, der = openssl(['pkey', '-in', str(key_path), '-pubout', '-outform', 'DER'])
    if rc or rc2 or not pem.startswith(b'-----BEGIN PUBLIC KEY-----') or not der:
        raise Stop('鍵を読めません（openssl pkey）')
    return pem.decode('ascii'), sha256_hex(der)


def open_sealed(key_path, sealed_b64):
    """包んだトークン（base64）を開いて文字列を返す。開けなければ OpenError（中身は出さない）。"""
    try:
        data = base64.b64decode(sealed_b64, validate=True)
    except (binascii.Error, ValueError):
        raise OpenError() from None
    try:
        rc, out = openssl(['pkeyutl', '-decrypt', '-inkey', str(key_path), *OPEN_OPTS], data=data)
    except (OSError, subprocess.TimeoutExpired):
        raise OpenError() from None
    if rc != 0:
        raise OpenError()
    try:
        return out.decode('ascii')
    except UnicodeDecodeError:
        raise OpenError() from None


# ---- Bot の設定 ----

def settings_snapshot(claude_dir):
    """Bot の設定を読む。(中身のバイト列か None, 辞書か None, 問題か None)。リンクはたどらない。"""
    try:
        dfd = os.open(claude_dir, DIR_FLAGS)
    except OSError:
        return None, None, 'Bot の設定のフォルダ（~/.iyakusai/claude-bot）がありません'
    try:
        raw, problem = read_at(dfd, 'settings.json', MAX_SETTINGS_BYTES)
    finally:
        os.close(dfd)
    if problem:
        return None, None, f'Bot の設定（settings.json）を読めません（{problem}）'
    if raw is None:
        return None, {}, None
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        return raw, None, 'Bot の設定（settings.json）が JSON として読めません'
    if not isinstance(data, dict) or not isinstance(data.get('env', {}), dict):
        return raw, None, 'Bot の設定（settings.json）の形が違います'
    return raw, data, None


def settings_refusal(data, claude_dir):
    """入れ替えてはいけない設定なら理由（取り決め §7 の 2）。"""
    env = data.get('env') or {}
    if any(str(k).startswith('ANTHROPIC_') for k in env):
        return 'Bot の設定に ANTHROPIC_* が残っています（別の接続先の設定）。担当者が片付けるまで、画面からは入れ替えられません'
    if os.path.lexists(pathlib.Path(claude_dir) / '.credentials.json'):
        return 'Bot の設定のフォルダに別のログイン（.credentials.json）があります。担当者が片付けるまで、画面からは入れ替えられません'
    tok = env.get(TOKEN_KEY)
    if tok is not None and not isinstance(tok, str):
        return 'Bot の設定の長期トークンの形が違います。担当者が確認してください'
    return None


def write_settings(claude_dir, data):
    """settings.json を、同じフォルダの一時ファイル（0600）→ rename で置き換える。"""
    dfd = os.open(claude_dir, DIR_FLAGS)
    try:
        write_at(dfd, 'settings.json', data)
    finally:
        os.close(dfd)


def remove_settings(claude_dir):
    dfd = os.open(claude_dir, DIR_FLAGS)
    try:
        unlink_at(dfd, 'settings.json')
        os.fsync(dfd)
    finally:
        os.close(dfd)


def current_token(data):
    env = data.get('env') if isinstance(data, dict) else None
    tok = env.get(TOKEN_KEY) if isinstance(env, dict) else None
    return tok if isinstance(tok, str) and tok else None


def duration_text(seconds):
    return f'{seconds // 60} 分' if seconds >= 60 and seconds % 60 == 0 else f'{seconds} 秒'


# ---- 本体 ----

class Job:
    def __init__(self, request, now, by=None, rid=None):
        self.request = request
        self.problem = None
        self.applied = False
        self.status = {'version': 1, 'requestId': request['id'] if request else rid, 'phase': 'accepted', 'message': '',
                       'token': dict(request['token']) if request else None, 'model': None,
                       'requestedBy': request['requestedBy'] if request else by, 'startedAt': now, 'updatedAt': now,
                       'finishedAt': None}


class Tool:
    def __init__(self, args, paths, out):
        self.home = pathlib.Path(paths['IY_HOME'])
        self.app = pathlib.Path(paths['IY_APP'])
        self.state = self.app / 'state'
        self.deploy_lock = self.app / DEPLOY_LOCK
        self.claude_dir = self.home / '.iyakusai' / 'claude-bot'
        self.record = self.home / '.iyakusai' / 'claude-token'
        self.key_dir = self.home / 'secrets' / 'host'
        self.key = self.key_dir / KEY_NAME
        self.lock_retry = args.lock_retry
        self.lock_patience = args.lock_patience
        self.verify_timeout = args.verify_timeout
        self.out = out
        self.stop_requested = False
        self.interruptible = False
        self.record.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.record, 0o700)

    # -- 出力と記録 --
    def log(self, message):
        self.out(mask(f'{now_iso()} {message}'))

    def append_history(self, entry):
        fd = os.open(self.record / 'history.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            os.write(fd, (mask(json.dumps(entry, ensure_ascii=False)) + '\n').encode('utf-8'))
        finally:
            os.close(fd)

    def seen(self, request_id):
        try:
            lines = (self.record / 'history.jsonl').read_text(encoding='utf-8').splitlines()
        except FileNotFoundError:
            return False
        for line in lines:
            with contextlib.suppress(ValueError, AttributeError):
                if json.loads(line).get('requestId') == request_id:
                    return True
        return False

    def record_read(self, name):
        """記録のフォルダの JSON（無い・読めないときは None）。"""
        try:
            return json.loads((self.record / name).read_text(encoding='utf-8'))
        except (FileNotFoundError, ValueError):
            return None

    def record_write(self, name, obj):
        dfd = os.open(self.record, DIR_FLAGS)
        try:
            write_at(dfd, name, json_bytes(obj))
        finally:
            os.close(dfd)

    def record_remove(self, name):
        with contextlib.suppress(FileNotFoundError):
            (self.record / name).unlink()

    # -- state/claude-token/ に書く（反映の錠を待たずに握れたときだけ） --
    def under_deploy_lock(self, fn, patience):
        """反映の錠を待たずに握れたら fn() を流してその値を返す。握れなければ、錠を持たずに間を置いて試し直す
        （patience 秒まで）。最後まで握れなければ NOT_DONE。"""
        deadline = time.monotonic() + patience
        while True:
            with try_lock(self.deploy_lock) as got:
                if got:
                    return fn()
            if self.stop_requested or time.monotonic() >= deadline:
                return NOT_DONE
            time.sleep(self.lock_retry)

    def folder(self, create):
        return open_dir_at(self.state, FOLDER, create)

    def write_state(self, name, obj, patience):
        def do():
            fd = self.folder(create=True)
            try:
                write_at(fd, name, json_bytes(obj))
            finally:
                os.close(fd)
            return True
        return self.under_deploy_lock(do, patience) is not NOT_DONE

    def write_status(self, status, final):
        """状態を書く。途中の状態は錠が取れなければ飛ばす。終わりの状態は試し直し、だめなら記録に残す（次の回が書く）。"""
        if self.write_state('status.json', status, self.lock_patience if final and not self.stop_requested else 0):
            if final:
                self.record_remove('pending-status.json')
            return True
        if final:
            self.record_write('pending-status.json', status)
            self.log('反映の錠が取れない（入れ替えの途中）ので、終わりの状態を記録に残しました（次の回が書きます）')
        else:
            self.log(f'反映の錠が取れないので、途中の状態（{status["phase"]}）の書き込みを飛ばしました')
        return False

    def flush_pending(self):
        pending = self.record_read('pending-status.json')
        if not isinstance(pending, dict):
            self.record_remove('pending-status.json')
            return
        if self.write_state('status.json', pending, 0):
            self.record_remove('pending-status.json')
            self.log(f'前の回の終わりの状態（{pending.get("phase")}）を書きました')

    def set_phase(self, job, phase, message, final=False, model=None):
        now = now_iso()
        job.status.update(phase=phase, message=message, updatedAt=now, model=model)
        if phase in FINISHED:
            job.status['finishedAt'] = now
        self.log(f'状態: {phase}: {message}')
        self.write_status(job.status, final=final)

    # -- 申告（host.json） --
    def key_state(self):
        """鍵の (PEM, 指紋, 作った時刻) か、使えなければ (None, 理由)。"""
        try:
            st = os.lstat(self.key)
            dst = os.lstat(self.key_dir)
        except FileNotFoundError:
            return None, '包むための鍵がありません（keygen）'
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077
                or not stat.S_ISDIR(dst.st_mode) or dst.st_uid != os.getuid() or stat.S_IMODE(dst.st_mode) & 0o077):
            return None, '包むための鍵のファイルの持ち主か権限が違います（0600・フォルダ 0700）'
        try:
            pem, fp = public_key(self.key)
        except (Stop, OSError, subprocess.TimeoutExpired):
            return None, '包むための鍵を読めません'
        created = datetime.datetime.fromtimestamp(st.st_mtime, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        return (pem, fp, created), None

    def declaration(self):
        key, why = self.key_state()
        raw, data, problem = settings_snapshot(self.claude_dir)
        if why is None and problem:
            why = problem
        if why is None:
            why = settings_refusal(data, self.claude_dir)
        tok = current_token(data) if data is not None else None
        return {'version': 1, 'accepting': why is None, 'reason': why or '',
                'publicKey': key[0] if key else '', 'keyFingerprint': key[1] if key else '',
                'keyCreatedAt': key[2] if key else None, 'maxTokenLength': MAX_TOKEN_LENGTH,
                'current': fingerprint(tok) if tok else None, 'checkedAt': now_iso(), 'cancellable': True}

    def refresh_host(self, patience=0):
        decl = self.declaration()
        if self.write_state('host.json', decl, patience):
            self.log(f'申告を書きました: {"受け付ける" if decl["accepting"] else "受け付けない（" + decl["reason"] + "）"}'
                     f'・鍵 {decl["keyFingerprint"][:16] or "なし"}')
            return True
        self.log('反映の錠が取れない（入れ替えの途中）ので、申告の書き込みを見送りました（次の回に書きます）')
        return False

    # -- 依頼の受け取り --
    def take_request(self):
        """request.json を 1 つ受け取る。無ければ None、錠が取れなければ NOT_DONE。
        反映の錠を握って：自分だけの名前へ rename で取り上げる → 読む → すぐ消す → 状態を書く（取り決め §7 の 1）。"""
        try:  # 錠を取る前の、読むだけの下見（無ければ錠を取らない）
            os.stat(self.state / FOLDER / 'request.json', follow_symlinks=False)
        except FileNotFoundError:
            return None
        except OSError:
            pass

        def do():
            fd = self.folder(create=False)
            if fd is None:
                return None
            try:
                taken = f'.request.json.taken-{secrets.token_hex(4)}'
                try:
                    os.rename('request.json', taken, src_dir_fd=fd, dst_dir_fd=fd)
                except FileNotFoundError:
                    return None  # 依頼が無い（アプリが取り消した）
                raw, problem = read_at(fd, taken, MAX_REQUEST_BYTES)
                try:
                    os.unlink(taken, dir_fd=fd)
                except OSError:  # フォルダなど。空なら消し、消せなければ取り上げた名前（. で始まる）のまま残す。誰も拾わない
                    try:
                        os.rmdir(taken, dir_fd=fd)
                    except OSError as e:
                        self.log(f'取り上げた依頼を消せないので、{taken} のまま残しました（{e.strerror}）')
                now = datetime.datetime.now(datetime.timezone.utc)
                request = None
                if problem is None:
                    request, problem = parse_request(raw, now)
                if request and problem is None and self.seen(request['id']):
                    problem = 'この依頼の ID は前に受け取っています'
                if request:
                    job = Job(request, now_iso())
                else:
                    rid, by = loose_fields(raw or b'')
                    job = Job(None, now_iso(), by=by, rid=rid)
                job.problem = problem
                if problem:
                    job.status.update(phase='refused', finishedAt=job.status['startedAt'],
                                      message=f'依頼を断りました（{problem}）。Bot の設定は変わっていません。')
                else:
                    job.status['message'] = '依頼を受け付けました。開いて形を確認しています。'
                write_at(fd, 'status.json', json_bytes(job.status))
                # 届けられなかった前の回の状態は、この依頼の状態に置き換わった（あとで書くと新しい状態を古いもので上書きする）
                if (self.record / 'pending-status.json').exists():
                    self.record_remove('pending-status.json')
                    self.log('届けられなかった前の回の状態は、新しい依頼の状態に置き換わりました（記録 history.jsonl にあります）')
                return job
            finally:
                os.close(fd)

        job = self.under_deploy_lock(do, self.lock_patience)
        if job is NOT_DONE:
            self.log('反映の錠が取れない（入れ替えの途中）ので、依頼を残しました（次に起こされたときに受け取ります）')
            return NOT_DONE
        if job is not None:
            by = job.status['requestedBy'] or {}
            self.log(f'依頼を受け取りました: {job.status["requestId"]}（{by.get("name", "")}）'
                     f' トークン {job.status["token"] or "（形が違う）"}')
            self.log(f'状態: {job.status["phase"]}: {job.status["message"]}')
        return job

    # -- 1 件の処理 --
    def process(self, job):
        if job.status['phase'] == 'refused':
            self.finish(job)
            return
        try:
            phase, message, model = self.replace(job)
        except Refuse as e:
            phase, message, model = 'refused', f'{e}。Bot の設定は変わっていません。', None
        except Interrupted:
            phase, message, model = self.give_back(job, 'ホストの停止などで止められた')
        except Exception:  # noqa: BLE001 どんな失敗でも、設定を戻して最後の状態を書く
            self.log('思わぬ失敗:\n' + traceback.format_exc())
            phase, message, model = self.give_back(job, '思わぬ失敗があった')
        self.set_phase(job, phase, message, final=True, model=model)
        self.finish(job)

    def give_back(self, job, why):
        """書いたあとなら前の設定へ戻す。(phase, message, model)。"""
        if not job.applied:
            return 'failed', f'{why}ので、入れ替えを取りやめました。Bot の設定は変わっていません。', None
        return self.restore(why)

    def replace(self, job):
        """開く → 確かめる → 控える → 書く → 確かめる。最後の (phase, message, model) を返す。断るときは Refuse。"""
        req = job.request
        key, why = self.key_state()
        if key is None:
            raise Refuse(why)
        if req['keyFingerprint'] != key[1]:
            raise Refuse('包んだ鍵がホストの今の鍵と違います（鍵を作り直した直後など）。画面を再読み込みしてから貼り直してください')
        try:
            token = open_sealed(self.key, req['sealed'])
        except OpenError:
            raise Refuse('包んだトークンを開けませんでした') from None
        if token_problem(token):
            raise Refuse(f'トークンの形が違います（{token_problem(token)}）')
        if fingerprint(token) != req['token']:
            raise Refuse('開いたトークンの長さか指紋が、依頼と合いません')
        raw, data, problem = settings_snapshot(self.claude_dir)
        if problem:
            raise Refuse(problem)
        refusal = settings_refusal(data, self.claude_dir)
        if refusal:
            raise Refuse(refusal)
        if current_token(data) == token:
            raise Refuse('貼られたトークンは、今 Bot の設定に入っているものと同じです')
        env = dict(data.get('env') or {})
        env[TOKEN_KEY] = token
        new = json_bytes({**data, 'env': env})
        # 控える（取り決め §7 の 3）。書く前の中身と、書く中身の SHA-256。途中で終わっても次の回が戻せる
        self.record_write('attempt.json', {'version': 1, 'requestId': req['id'], 'savedAt': now_iso(),
                                           'original': raw.decode('utf-8') if raw is not None else None,
                                           'wrote': sha256_hex(new), 'status': job.status})
        job.applied = True
        write_settings(self.claude_dir, new)
        self.log(f'Bot の設定に新しいトークン（{fingerprint(token)}）を書きました。試しの問い合わせをします')
        del token, new
        self.set_phase(job, 'verifying', '新しいトークンを Bot の設定に書きました。試しの問い合わせで確認しています（最長 4 分）。')
        ok, model, why = self.verify()
        if self.stop_requested:
            raise Interrupted()
        if not ok:
            return self.restore(why)
        os.replace(self.record / 'attempt.json', self.record / 'previous.json')
        said = f'（答えたモデル：{model}）' if model else ''
        return 'done', f'新しい長期トークンに入れ替え、試しの問い合わせで確認しました{said}。', model

    def restore(self, why):
        """前の設定へ戻す（取り決め §7 の 6）。設定がまだ自分の書いた中身のときだけ。(phase, message, None)。"""
        attempt = self.record_read('attempt.json')
        if not isinstance(attempt, dict) or not isinstance(attempt.get('wrote'), str):
            return 'failed', f'{why}ので前の設定に戻そうとしましたが、控えを読めませんでした。すぐに担当者が確認してください。', None
        try:
            raw, _, _ = settings_snapshot(self.claude_dir)
            original = attempt.get('original')
            if (raw is None and original is None) or (raw is not None and isinstance(original, str) and raw == original.encode('utf-8')):
                # 書く前に終わった（控えを書いた直後に落ちた・書けなかった）。設定は元のまま
                self.record_remove('attempt.json')
                return 'failed', f'{why}ので、入れ替えを取りやめました。Bot の設定は変わっていません。', None
            if raw is None or sha256_hex(raw) != attempt['wrote']:
                # Bot などが途中で書き換えた。上書きしない。控えは手で戻せるよう 1 世代の控えへ
                os.replace(self.record / 'attempt.json', self.record / 'previous.json')
                return 'failed', (f'{why}ので前の設定に戻そうとしましたが、Bot の設定が途中で別の変更で書き換わっていたので、'
                                  '戻していません。すぐに担当者が確認してください。'), None
            if original is None:
                remove_settings(self.claude_dir)
            else:
                write_settings(self.claude_dir, original.encode('utf-8'))
            self.record_remove('attempt.json')
        except Exception:  # noqa: BLE001 attempt.json は残す（次の回がもう一度戻す）
            self.log('前の設定に戻すときに思わぬ失敗:\n' + traceback.format_exc())
            return 'failed', f'{why}ので前の設定に戻そうとしましたが、戻せませんでした。すぐに担当者が確認してください。', None
        self.log('前の設定に戻しました')
        return 'failed', f'{why}ので、前の設定に戻しました。Bot は前のトークンのままです。', None

    def verify(self):
        """core の中で claude -p の試しの問い合わせ（取り決め §7 の 5）。(通ったか, モデル, 通らない理由)。
        出力は状態にも記録にも入れない（理由は決まった文から選ぶ）。"""
        args = ['docker', 'exec', '-i', CORE, 'claude', '-p', '--model', 'opus', '--output-format', 'json',
                '--disallowedTools', DENIED_TOOLS, '--strict-mcp-config']
        # 止められたら、問い合わせを殺して戻しに進む（subprocess.run は例外のときに子を殺す）。ほかの所では止まらずに区切りまで進む
        self.interruptible = True
        try:
            if self.stop_requested:
                raise Interrupted()
            p = subprocess.run(args, input=VERIFY_PROMPT.encode('utf-8'), capture_output=True, timeout=self.verify_timeout,
                               cwd=self.home)
        except subprocess.TimeoutExpired:
            return False, None, f'試しの問い合わせが {duration_text(self.verify_timeout)}で終わらなかった'
        except OSError:
            return False, None, 'docker を呼べなかった'
        finally:
            self.interruptible = False
        try:
            j = json.loads(p.stdout.decode('utf-8', 'replace'))
        except ValueError:
            j = None
        if not isinstance(j, dict):
            if p.returncode in (125, 126, 127) or b'No such container' in p.stderr or b'is not running' in p.stderr:
                return False, None, 'core のコンテナで claude を呼べなかった（core が止まっているなど）'
            return False, None, '試しの問い合わせの答えを読めなかった'
        if j.get('is_error'):
            said = str(j.get('result') or '') + ' ' + str(j.get('api_error_status') or '')
            if re.search(r'401|403|auth|oauth|login|token|credential|unauthori[sz]ed|expired', said, re.I):
                return False, None, 'Claude が認証を受け付けなかった（トークンが正しくない・期限が切れているなど）'
            return False, None, 'Claude が誤りを返した'
        if p.returncode != 0:
            return False, None, 'Claude の終了コードが 0 ではなかった'
        result = j.get('result')
        if not isinstance(result, str) or not result.strip():
            return False, None, '試しの問い合わせの答えが空だった'
        # 答えたモデルの名前は、取れたら出すだけ（CLI の出力の形が少し変わっても、確かめを落とさない）
        usage = j.get('modelUsage')
        models = [m for m in (usage if isinstance(usage, dict) else {}) if isinstance(m, str) and MODEL_RE.fullmatch(m)]
        return True, next((m for m in models if 'opus' in m), models[0] if models else None), ''

    def finish(self, job):
        s = job.status
        self.append_history({'version': 1, 'requestId': s['requestId'], 'receivedAt': s['startedAt'],
                             'requestedAt': job.request['requestedAt'] if job.request else None,
                             'requestedBy': s['requestedBy'], 'token': s['token'], 'phase': s['phase'],
                             'message': s['message'], 'model': s['model'], 'finishedAt': s.get('finishedAt') or now_iso()})
        self.log(f'終わり: {s["phase"]}: {s["message"]}')

    # -- 前の回の残り（取り決め §7 の 0） --
    def recover(self):
        attempt = self.record_read('attempt.json')
        if attempt is None:
            if (self.record / 'attempt.json').exists():
                self.log('attempt.json を読めません。担当者が確認してください（設定は触っていません）')
            return
        self.log('前の回が、書いたあと確かめの前に終わっていました。前の設定へ戻します')
        phase, message, _ = self.restore('前の回が途中で終わった')
        status = attempt.get('status') if isinstance(attempt.get('status'), dict) else None
        if status and isinstance(status.get('requestId'), str):
            now = now_iso()
            status.update(phase=phase, message=message, model=None, updatedAt=now, finishedAt=now)
            self.write_status(status, final=True)
            self.append_history({'version': 1, 'requestId': status['requestId'], 'receivedAt': status.get('startedAt'),
                                 'requestedBy': status.get('requestedBy'), 'token': status.get('token'), 'phase': phase,
                                 'message': message, 'model': None, 'finishedAt': now, 'recovered': True})

    def tidy_state(self):
        """前の回が途中で落ちた残り（取り決め §7 の 0）を、反映の錠が待たずに取れたときだけ片付ける（取れなければ次の回）。
        - 取り上げた依頼の名前（.request.json.taken-*）：取り上げた直後に落ちると暗号文が残るので消す。
        - 終わっていない状態（accepted・verifying）なのに、回の途中の控えも届けられなかった状態も無い：控えを書く前に
          落ちた（accepted）か、控えを片付けたあと状態を書く前に落ちた（verifying）。動いている回は無い（実行の錠を
          握っている）ので failed にして、画面が「進んでいます」で塞がったままにならないようにする。"""
        if (self.record / 'attempt.json').exists() or (self.record / 'pending-status.json').exists():
            return

        def do():
            fd = self.folder(create=False)
            if fd is None:
                return None
            try:
                for name in os.listdir(fd):
                    if name.startswith('.request.json.taken-'):
                        try:
                            os.unlink(name, dir_fd=fd)
                        except OSError:
                            with contextlib.suppress(OSError):
                                os.rmdir(name, dir_fd=fd)
                        self.log(f'前の回が取り上げたまま残した依頼 {name} を消しました')
                raw, problem = read_at(fd, 'status.json', 1 << 20)
                try:
                    status = json.loads(raw) if raw and not problem else None
                except ValueError:
                    status = None
                if not isinstance(status, dict) or status.get('phase') not in UNFINISHED:
                    return None
                was, now = status['phase'], now_iso()
                message = ('前の回が途中で終わりました（ホストの再起動など）。Bot の設定は変わっていません。' if was == 'accepted' else
                           '前の回が途中で終わりました（ホストの再起動など）。Bot の設定がどうなったか、担当者が確認してください。')
                status.update(phase='failed', message=message, model=None, updatedAt=now, finishedAt=now)
                write_at(fd, 'status.json', json_bytes(status))
                return status, was
            finally:
                os.close(fd)

        done = self.under_deploy_lock(do, 0)
        if done is NOT_DONE or done is None:
            return
        status, was = done
        self.log(f'途中で終わっていた回（{was}）を failed にしました')
        self.append_history({'version': 1, 'requestId': status.get('requestId'), 'receivedAt': status.get('startedAt'),
                             'requestedBy': status.get('requestedBy'), 'token': status.get('token'), 'phase': 'failed',
                             'message': status['message'], 'model': None, 'finishedAt': status['finishedAt'], 'stale': was})

    # -- 入口 --
    def run(self):
        with try_lock(self.record / 'run.lock') as got:
            if not got:
                self.log('ほかの回が動いているので、依頼はその回に任せます')
                return 0
            self.recover()
            self.flush_pending()
            self.tidy_state()
            for _ in range(MAX_REQUESTS_PER_RUN):
                if self.stop_requested:
                    break
                job = self.take_request()
                if job is None or job is NOT_DONE:
                    break
                self.process(job)
            self.refresh_host()
        return 0

    def keygen(self, rotate):
        with try_lock(self.record / 'run.lock') as got:
            if not got:
                raise Stop('ほかの回が動いています。終わってから流してください')
            secrets_dir = self.home / 'secrets'
            for d in (secrets_dir, self.key_dir):
                if not d.exists():
                    d.mkdir(mode=0o700)
                st = os.lstat(d)
                if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
                    raise Stop(f'{d.name} がこの利用者のフォルダではありません（リンクなど）')
            os.chmod(self.key_dir, 0o700)
            if os.path.lexists(self.key) and not rotate:
                self.log('鍵はもうあります（作り直すときは --rotate）。申告だけ書き直します')
            else:
                tmp = self.key_dir / f'.{KEY_NAME}.{os.getpid()}.{secrets.token_hex(4)}.tmp'
                old = os.umask(0o077)
                try:
                    rc, _ = openssl(['genpkey', '-algorithm', 'RSA', '-pkeyopt', f'rsa_keygen_bits:{KEY_BITS}', '-out', str(tmp)],
                                    timeout=300)
                    if rc != 0 or not tmp.is_file():
                        with contextlib.suppress(FileNotFoundError):
                            tmp.unlink()
                        raise Stop('鍵を作れませんでした（openssl genpkey）')
                    os.chmod(tmp, 0o600)
                    os.replace(tmp, self.key)
                finally:
                    os.umask(old)
                _, fp = public_key(self.key)
                self.log(f'鍵を{"作り直しました" if rotate else "作りました"}: 指紋 {fp[:16]}…（{KEY_BITS} bit）')
            if not self.refresh_host(self.lock_patience):
                raise Stop('反映の錠が取れないので、申告を書けませんでした。入れ替えが終わってから流し直してください')
        return 0

    def retire(self):
        """申告を消し、待っている依頼を取り下げる（画面からこの機能が消える）。"""
        with try_lock(self.record / 'run.lock') as got:
            if not got:
                raise Stop('ほかの回が動いています。終わってから流してください')

            def do():
                fd = self.folder(create=False)
                if fd is None:
                    return []
                try:
                    unlink_at(fd, 'host.json')
                    withdrawn = []
                    taken = f'.request.json.taken-{secrets.token_hex(4)}'
                    with contextlib.suppress(FileNotFoundError):
                        os.rename('request.json', taken, src_dir_fd=fd, dst_dir_fd=fd)
                        raw, _ = read_at(fd, taken, MAX_REQUEST_BYTES)
                        with contextlib.suppress(OSError):
                            os.unlink(taken, dir_fd=fd)
                        withdrawn.append(loose_fields(raw or b''))
                    return withdrawn
                finally:
                    os.close(fd)

            withdrawn = self.under_deploy_lock(do, self.lock_patience)
            if withdrawn is NOT_DONE:
                raise Stop('反映の錠が取れないので、申告を消せませんでした。入れ替えが終わってから流し直してください')
            for rid, by in withdrawn:
                self.append_history({'version': 1, 'requestId': rid, 'requestedBy': by, 'phase': 'withdrawn',
                                     'message': '道具を外すときに、待っていた依頼を取り下げました。', 'finishedAt': now_iso()})
            self.log(f'申告を消しました（画面からこの機能が消えます）。取り下げた依頼 {len(withdrawn)} 件')
        return 0

    def undo(self):
        """1 世代の控えと今の設定を入れ替える（もう一度流すと戻る）。試しの問い合わせの結果を出す（自動では戻さない）。"""
        with try_lock(self.record / 'run.lock') as got:
            if not got:
                raise Stop('ほかの回が動いています。終わってから流してください')
            previous = self.record_read('previous.json')
            if not isinstance(previous, dict) or 'original' not in previous:
                raise Stop('1 世代の控え（previous.json）がありません。何も変えていません')
            if (self.record / 'attempt.json').exists():
                raise Stop('途中の回の控え（attempt.json）が残っています。先に run で片付けてください')
            raw, _, problem = settings_snapshot(self.claude_dir)
            if problem and raw is None:
                raise Stop(problem)
            self.record_write('previous.json', {'version': 1, 'savedAt': now_iso(), 'original': raw.decode('utf-8') if raw is not None else None,
                                                'undo': True})
            if previous['original'] is None:
                remove_settings(self.claude_dir)
            else:
                write_settings(self.claude_dir, previous['original'].encode('utf-8'))
            _, data, _ = settings_snapshot(self.claude_dir)
            tok = current_token(data)
            self.log(f'控えの設定に戻しました（今のトークン {fingerprint(tok) if tok else "なし"}）。もう一度 undo すると戻ります')
            self.append_history({'version': 1, 'requestId': None, 'phase': 'undo', 'token': fingerprint(tok) if tok else None,
                                 'message': '手で 1 世代の控えに戻しました。', 'finishedAt': now_iso()})
            ok, model, why = self.verify()
            self.log(f'試しの問い合わせ: 通った（{model}）' if ok else f'試しの問い合わせ: 通らなかった（{why}）')
            self.refresh_host(self.lock_patience)
        return 0 if ok else 1

    def check(self, verify):
        """読むだけ。トークンの値は出さない（長さと SHA-256 の先頭 8 桁まで）。"""
        key, why = self.key_state()
        self.out(f'鍵: 指紋 {key[1][:16]}…・作った時刻 {key[2]}' if key else f'鍵: {why}')
        raw, data, problem = settings_snapshot(self.claude_dir)
        if problem:
            self.out(f'Bot の設定: {problem}')
        else:
            tok = current_token(data)
            self.out(f'Bot の設定: {"あり" if raw is not None else "無い"}・env のキー {sorted(data.get("env") or {})}')
            self.out(f'今のトークン: {fingerprint(tok) if tok else "なし"}')
            self.out(f'画面から入れ替えられるか: {settings_refusal(data, self.claude_dir) or "はい"}')
        prev = self.record_read('previous.json')
        prev_tok = None
        if isinstance(prev, dict) and isinstance(prev.get('original'), str):
            with contextlib.suppress(ValueError):
                prev_tok = current_token(json.loads(prev['original']))
        self.out(f'1 世代の控え: {"なし" if prev is None else "あり・トークン " + str(fingerprint(prev_tok) if prev_tok else "なし")}')
        self.out(f'途中の回の控え（attempt.json）: {"残っている（次の run が戻す）" if (self.record / "attempt.json").exists() else "なし"}')
        self.out(f'届けられなかった状態: {"あり（次の run が書く）" if (self.record / "pending-status.json").exists() else "なし"}')
        fd = self.folder(create=False) if self.state.is_dir() else None
        if fd is None:
            self.out('申告: なし（画面にこの機能は出ません）')
        else:
            try:
                raw_h, _ = read_at(fd, 'host.json', 1 << 20)
                waiting, _ = read_at(fd, 'request.json', MAX_REQUEST_BYTES)
            finally:
                os.close(fd)
            try:
                h = json.loads(raw_h) if raw_h else None
            except ValueError:
                h = None
            if not isinstance(h, dict):
                self.out('申告: なし（画面にこの機能は出ません）' if raw_h is None else '申告: 読めません')
            else:
                accepting = '受け付ける' if h.get('accepting') else f'受け付けない（{h.get("reason")}）'
                self.out(f'申告: {accepting}・書いた時刻 {h.get("checkedAt")}')
            self.out(f'待っている依頼: {"あり" if waiting is not None else "なし"}')
        if not verify:
            return 0
        ok, model, why = self.verify()
        self.out(f'試しの問い合わせ: 通った（{model}）' if ok else f'試しの問い合わせ: 通らなかった（{why}）')
        return 0 if ok else 1


NOT_DONE = object()


def main(argv=None, out=print, resolve=iyakusai_paths.resolve):
    ap = argparse.ArgumentParser(description='Bot の AI（Claude）の長期トークンを画面から入れ替える（ホスト側）')
    ap.add_argument('command', choices=['run', 'keygen', 'check', 'undo', 'retire'])
    ap.add_argument('--rotate', action='store_true', help='keygen：鍵を作り直す（待っている依頼は断られる）')
    ap.add_argument('--verify', action='store_true', help='check：試しの問い合わせもする（設定は変えない）')
    ap.add_argument('--lock-retry', type=float, default=LOCK_RETRY, help=argparse.SUPPRESS)
    ap.add_argument('--lock-patience', type=float, default=LOCK_PATIENCE, help=argparse.SUPPRESS)
    ap.add_argument('--verify-timeout', type=int, default=VERIFY_TIMEOUT, help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    try:
        paths = resolve()
    except iyakusai_paths.LayoutError as e:
        out(f'止めました: {e}')
        return 4
    try:
        tool = Tool(a, paths, out)
    except OSError as e:
        out(f'止めました: 記録のフォルダを用意できません（{e.strerror}）')
        return 4

    def on_term(signum, frame):
        tool.stop_requested = True
        if tool.interruptible:  # 試しの問い合わせの最中だけ、すぐに抜けて設定を戻す。ほかは区切りまで進んでから止まる
            raise Interrupted()

    if a.command == 'run':
        signal.signal(signal.SIGTERM, on_term)
    try:
        if a.command == 'run':
            return tool.run()
        if a.command == 'keygen':
            return tool.keygen(a.rotate)
        if a.command == 'retire':
            return tool.retire()
        if a.command == 'undo':
            return tool.undo()
        return tool.check(a.verify)
    except Stop as e:
        tool.log(f'止めました: {e}')
        return 3
    except Interrupted:
        tool.log('止められました')
        return 3


if __name__ == '__main__':
    sys.exit(main())
