#!/usr/bin/env python3
"""ops/claude-token の試験（2026-12-11）。Linux で流す：python3 -B -m unittest test_claude_token -v

本物の openssl で鍵を作り、包み（pkeyutl -encrypt）、道具の本物の開き方で開く。docker は fake_core.py（偽の core と claude）、
家は ops/vps/test_ops.py と同じ偽の家（配置 new）。トークンは実行時に組み立てる合成の文字列だけ。本番には触らない。
Node で包んで道具で開く往復は、統合アプリの試験 app/tests/unit/claude-token-openssl.test.ts（CI で必ず流す）。"""
import base64, contextlib, datetime, fcntl, hashlib, json, os, pathlib, secrets, shlex, shutil, signal, subprocess, sys
import tempfile, threading, time, unittest

HERE = pathlib.Path(__file__).resolve().parent
VPS = HERE.parent / 'vps'
sys.path.insert(0, str(VPS))
sys.path.insert(0, str(HERE))
import claude_token as ct  # noqa: E402
import test_ops as vt  # noqa: E402  偽の家を作る関数だけを使う

TOOL = HERE / 'claude_token.py'
FAKE_CORE = HERE / 'fake_core.py'
# 合成のトークンの頭。push のときの秘密の検出に掛からないよう、ソースにはつなげて書かない
PREFIX = '-'.join(('sk', 'ant', 'oat01')) + '-'
# 試験の中で作ったトークン（試験のあとで、出てよい場所のほかに残っていないかを全部調べる）
MADE = []


def token(marker, size=100):
    """目印（fake_core.py の good・auth など）入りの合成のトークン。"""
    body = marker + secrets.token_hex(8)
    value = PREFIX + body + 'Q' * (size - len(PREFIX) - len(body))
    MADE.append(value)
    return value


def iso(offset=0):
    t = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=offset)
    return t.strftime('%Y-%m-%dT%H:%M:%S.000Z')


_KEY = {}


def template_key():
    """試験全体で 1 つの鍵（毎回作ると遅い）。道具の keygen で作ったものを写して使う。"""
    if not _KEY:
        tmp = pathlib.Path(tempfile.mkdtemp(prefix='ctk-key-'))
        host = Host(tmp / 'h', keygen=False)
        p = host.tool('keygen')
        assert p.returncode == 0, p.stdout + p.stderr
        _KEY['pem'] = host.key.read_bytes()
        _KEY['root'] = tmp
    return _KEY['pem']


class Host:
    """偽の本番の家：配置 new・アプリの state/・Bot の設定（前のトークン入り）・偽の docker。"""

    def __init__(self, root, settings=..., keygen=True):
        self.root = pathlib.Path(root)
        self.root.mkdir(parents=True)
        self.home = vt.make_home(self.root, vt.NEW)
        (self.home / 'app' / 'state').mkdir()
        self.claude = self.home / '.iyakusai' / 'claude-bot'
        self.claude.mkdir(parents=True, mode=0o700)
        self.settings = self.claude / 'settings.json'
        self.old = token('oldgood')
        if settings is ...:
            settings = {'model': 'opus', 'env': {'CLAUDE_CODE_OAUTH_TOKEN': self.old, 'DISABLE_TELEMETRY': '1'}}
        if settings is not None:
            self.settings.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + '\n')
            self.settings.chmod(0o600)
        self.record = self.home / '.iyakusai' / 'claude-token'
        self.folder = self.home / 'app' / 'state' / 'claude-token'
        self.key = self.home / 'secrets' / 'host' / 'claude-token-intake.pem'
        self.lock_path = self.home / 'app' / ct.DEPLOY_LOCK
        self.core_log = self.root / 'core.jsonl'
        bindir = self.root / 'bin'
        bindir.mkdir()
        (bindir / 'docker').write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} -B {shlex.quote(str(FAKE_CORE))} "$@"\n')
        (bindir / 'docker').chmod(0o755)
        self.env = dict(os.environ, HOME=str(self.home), PATH=f'{bindir}{os.pathsep}{os.environ.get("PATH", "")}',
                        FAKE_CORE_SETTINGS=str(self.settings), FAKE_CORE_LOG=str(self.core_log),
                        FAKE_CORE_LOCK=str(self.lock_path), FAKE_CORE_HOLD='2')
        self.outputs = []
        if keygen:
            self.key.parent.mkdir(parents=True, mode=0o700)
            self.key.parent.parent.chmod(0o700)
            self.key.write_bytes(template_key())
            self.key.chmod(0o600)
            p = self.tool('keygen')
            assert p.returncode == 0, p.stdout + p.stderr

    def args(self, *args, patience=3, verify_timeout=5):
        return [sys.executable, '-B', str(TOOL), *args, '--lock-retry', '0.1', '--lock-patience', str(patience),
                '--verify-timeout', str(verify_timeout)]

    def tool(self, *args, **kw):
        p = subprocess.run(self.args(*args, **kw), env=self.env, capture_output=True, text=True, timeout=120,
                           stdin=subprocess.DEVNULL)
        self.outputs.append(p.stdout + p.stderr)
        return p

    def start(self, *args, **kw):
        out = open(self.root / 'started.out', 'w')
        proc = subprocess.Popen(self.args(*args, **kw), env=self.env, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        out.close()
        return proc

    def finished(self, proc):
        proc.wait(timeout=120)
        text = (self.root / 'started.out').read_text()
        self.outputs.append(text)
        return text

    # -- state/claude-token/ --
    def read(self, name):
        return json.loads((self.folder / name).read_text())

    def host(self):
        return self.read('host.json')

    def seal(self, value, mgf1='sha256', pem=None):
        """openssl の CLI で包む（アプリの Node の包み方と同じ決まり。Node との往復はアプリの試験）。"""
        pub = self.root / 'pub.pem'
        pub.write_text(pem or self.host()['publicKey'])
        p = subprocess.run(['openssl', 'pkeyutl', '-encrypt', '-pubin', '-inkey', str(pub), '-pkeyopt', 'rsa_padding_mode:oaep',
                            '-pkeyopt', 'rsa_oaep_md:sha256', '-pkeyopt', f'rsa_mgf1_md:{mgf1}'],
                           input=value.encode(), capture_output=True, check=True)
        return base64.b64encode(p.stdout).decode()

    def request(self, value, rid=None, raw=None, **over):
        body = {'version': 1, 'id': rid or secrets.token_hex(16), 'kind': 'replace',
                'keyFingerprint': self.host()['keyFingerprint'], 'sealed': self.seal(value) if value else 'AAAA',
                'token': ct.fingerprint(value) if value else {'length': 100, 'sha256': '00000000'},
                'requestedAt': iso(), 'requestedBy': {'userId': 'discord-0001', 'name': '合成 委員長'}}
        body.update(over)
        data = raw if raw is not None else json.dumps(body, ensure_ascii=False).encode()
        tmp = self.folder / '.request.json.tmp'
        tmp.write_bytes(data)
        tmp.chmod(0o600)
        os.replace(tmp, self.folder / 'request.json')
        return body

    def current(self):
        return json.loads(self.settings.read_text())['env'].get('CLAUDE_CODE_OAUTH_TOKEN')

    def history(self):
        p = self.record / 'history.jsonl'
        return [json.loads(line) for line in p.read_text().splitlines()] if p.exists() else []

    def core_calls(self):
        return [json.loads(line) for line in self.core_log.read_text().splitlines()] if self.core_log.exists() else []

    @contextlib.contextmanager
    def deploy_lock(self):
        """反映の錠を握る（deploy-image.py が入れ替えている途中のつもり）。"""
        fd = os.open(self.lock_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def leftovers(self):
        return sorted(p.name for p in self.folder.iterdir() if p.name.startswith('.'))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        MADE.clear()
        self.h = Host(pathlib.Path(self.tmp.name) / 'host')

    def tearDown(self):
        # どの試験も：作ったトークンが、出てよい場所のほかに無い（試験が落ちていても調べる）
        self.assertNoLeak(*MADE)

    def assertNoLeak(self, *tokens):
        """トークンが、出てよい場所（Bot の設定・1 世代の控え・回の途中の控え）のほかに無い。全部の SHA-256 も無い。"""
        allowed = {self.h.settings, self.h.record / 'previous.json', self.h.record / 'attempt.json'}
        for value in tokens:
            needles = (value.encode(), hashlib.sha256(value.encode()).hexdigest().encode())
            for p in pathlib.Path(self.tmp.name).rglob('*'):
                if p.is_file() and not p.is_symlink() and p not in allowed:
                    data = p.read_bytes()
                    for n in needles:
                        self.assertNotIn(n, data, f'{p} に残っている')
            for text in self.h.outputs:
                self.assertNotIn(value, text)
                self.assertNotIn(hashlib.sha256(value.encode()).hexdigest(), text)


class SealTest(Base):
    """包む・開くの決まり（取り決め §6）。本物の openssl。"""

    def test_keygen_writes_key_and_declaration(self):
        st = os.stat(self.h.key)
        self.assertEqual(st.st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(self.h.key.parent).st_mode & 0o777, 0o700)
        h = self.h.host()
        self.assertEqual(h['version'], 1)
        self.assertTrue(h['accepting'], h)
        self.assertTrue(h['cancellable'])
        self.assertEqual(h['maxTokenLength'], ct.MAX_TOKEN_LENGTH)
        self.assertEqual(h['current'], ct.fingerprint(self.h.old))
        # 指紋は SPKI の DER の SHA-256（アプリが PEM から計算し直して照らす）
        der = subprocess.run(['openssl', 'pkey', '-pubin', '-outform', 'DER'], input=h['publicKey'].encode(), capture_output=True,
                             check=True).stdout
        self.assertEqual(h['keyFingerprint'], hashlib.sha256(der).hexdigest())
        text = subprocess.run(['openssl', 'pkey', '-pubin', '-noout', '-text'], input=h['publicKey'].encode(), capture_output=True,
                              check=True).stdout.decode()
        self.assertIn('3072 bit', text)
        self.assertEqual(os.stat(self.h.folder).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(self.h.folder / 'host.json').st_mode & 0o777, 0o600)

    def test_round_trip_and_mgf1_mismatch(self):
        value = token('good')
        self.assertEqual(ct.open_sealed(self.h.key, self.h.seal(value)), value)
        # 定番の落とし穴：OAEP は SHA-256 でも MGF1 が SHA-1 のまま包んだもの（Java などの既定）は開けない
        with self.assertRaises(ct.OpenError):
            ct.open_sealed(self.h.key, self.h.seal(value, mgf1='sha1'))
        with self.assertRaises(ct.OpenError):
            ct.open_sealed(self.h.key, 'not base64!')
        sealed = bytearray(base64.b64decode(self.h.seal(value)))
        sealed[10] ^= 1
        with self.assertRaises(ct.OpenError):
            ct.open_sealed(self.h.key, base64.b64encode(bytes(sealed)).decode())

    def test_largest_token_fits(self):
        value = token('good', size=ct.MAX_TOKEN_LENGTH)
        self.assertEqual(ct.open_sealed(self.h.key, self.h.seal(value)), value)
        self.assertLessEqual(len(self.h.seal(value)), ct.MAX_SEALED)

    def test_keygen_keeps_the_key_and_rotate_replaces_it(self):
        before = self.h.host()['keyFingerprint']
        self.assertEqual(self.h.tool('keygen').returncode, 0)
        self.assertEqual(self.h.host()['keyFingerprint'], before)
        p = self.h.tool('keygen', '--rotate')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        after = self.h.host()['keyFingerprint']
        self.assertNotEqual(after, before)
        self.assertEqual(os.stat(self.h.key).st_mode & 0o777, 0o600)
        self.assertEqual([p.name for p in self.h.key.parent.iterdir()], [ct.KEY_NAME])  # 一時ファイルを残さない

    def test_token_shape(self):
        self.assertIsNone(ct.token_problem(token('good')))
        for bad in ('short', token('good') + ' x', token('good') + '\n', token('good', size=ct.MAX_TOKEN_LENGTH + 1), 'é' * 50):
            self.assertIsNotNone(ct.token_problem(bad), bad[:20])


class ReplaceTest(Base):
    """入れ替え：開く → 控える → 書く → 確かめる → 通らなければ戻す（取り決め §7）。"""

    def test_success(self):
        new = token('good')
        before = self.h.settings.read_bytes()
        req = self.h.request(new)
        p = self.h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        s = self.h.read('status.json')
        self.assertEqual(s['phase'], 'done', s)
        self.assertEqual(s['requestId'], req['id'])
        self.assertEqual(s['token'], ct.fingerprint(new))
        self.assertEqual(s['model'], 'claude-opus-5')
        self.assertIsNotNone(s['finishedAt'])
        self.assertEqual(s['requestedBy'], {'userId': 'discord-0001', 'name': '合成 委員長'})
        # 替えたのはトークンだけ（ほかのキー・順番はそのまま）。0600
        data = json.loads(self.h.settings.read_text())
        self.assertEqual(list(data), ['model', 'env'])
        self.assertEqual(data['env'], {'CLAUDE_CODE_OAUTH_TOKEN': new, 'DISABLE_TELEMETRY': '1'})
        self.assertEqual(os.stat(self.h.settings).st_mode & 0o777, 0o600)
        # 確かめは、新しいトークンを書いたあとで、反映の錠を握らずに流れた
        calls = self.h.core_calls()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['token'], ct.fingerprint(new))
        self.assertTrue(calls[0]['lockFree'])
        self.assertIn('--disallowedTools', calls[0]['argv'])
        # 1 世代の控えは前の設定。回の途中の控え・依頼・取り上げた名前は残らない
        self.assertEqual(json.loads((self.h.record / 'previous.json').read_text())['original'].encode(), before)
        self.assertEqual(os.stat(self.h.record / 'previous.json').st_mode & 0o777, 0o600)
        self.assertFalse((self.h.record / 'attempt.json').exists())
        self.assertFalse((self.h.folder / 'request.json').exists())
        self.assertEqual(self.h.leftovers(), [])
        # 申告の「今のトークン」も新しいものに
        self.assertEqual(self.h.host()['current'], ct.fingerprint(new))
        hist = self.h.history()
        self.assertEqual([(x['requestId'], x['phase'], x['token']) for x in hist], [(req['id'], 'done', ct.fingerprint(new))])
        self.assertNoLeak(new, self.h.old)

    def test_second_success_keeps_one_generation(self):
        first, second = token('good'), token('good')
        self.h.request(first)
        self.h.tool('run')
        self.h.request(second)
        self.h.tool('run')
        self.assertEqual(self.h.current(), second)
        prev = json.loads((self.h.record / 'previous.json').read_text())
        self.assertIn(first, prev['original'])
        self.assertNotIn(self.h.old, (self.h.record / 'previous.json').read_text())  # 古いトークンをためない
        self.assertEqual(sorted(p.name for p in self.h.record.iterdir()), ['history.jsonl', 'previous.json', 'run.lock'])

    def check_restored(self, new, words):
        before = self.h.settings.read_bytes()
        self.h.request(new)
        p = self.h.tool('run', verify_timeout=2)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        s = self.h.read('status.json')
        self.assertEqual(s['phase'], 'failed', s)
        self.assertIn(words, s['message'])
        self.assertIn('前の設定に戻しました', s['message'])
        self.assertEqual(self.h.settings.read_bytes(), before)  # 前と同じバイト列
        self.assertEqual(self.h.core_calls()[-1]['token'], ct.fingerprint(new))  # 確かめたのは新しいトークン
        self.assertFalse((self.h.record / 'attempt.json').exists())
        self.assertFalse((self.h.record / 'previous.json').exists())  # 成功していないので 1 世代の控えは作らない
        self.assertEqual(self.h.host()['current'], ct.fingerprint(self.h.old))
        self.assertNoLeak(new, self.h.old)
        return s

    def test_auth_failure_restores(self):
        self.check_restored(token('auth'), '認証を受け付けなかった')

    def test_timeout_restores(self):
        self.check_restored(token('slow'), '2 秒で終わらなかった')

    def test_core_missing_restores(self):
        self.check_restored(token('nocore'), 'core のコンテナで claude を呼べなかった')

    def test_output_is_not_copied(self):
        s = self.check_restored(token('echo'), '答えを読めなかった')
        self.assertNotIn('raw output', s['message'])

    def test_failure_keeps_the_earlier_generation(self):
        good = token('good')
        self.h.request(good)
        self.h.tool('run')
        prev = (self.h.record / 'previous.json').read_bytes()
        self.h.request(token('auth'))
        self.h.tool('run')
        self.assertEqual(self.h.current(), good)
        self.assertEqual((self.h.record / 'previous.json').read_bytes(), prev)

    def test_changed_during_verify_is_not_overwritten(self):
        new = token('mutate')
        self.h.request(new)
        self.h.tool('run')
        s = self.h.read('status.json')
        self.assertEqual(s['phase'], 'failed')
        self.assertIn('別の変更で書き換わっていた', s['message'])
        self.assertIn('担当者が確認して', s['message'])
        data = json.loads(self.h.settings.read_text())
        self.assertEqual(data['env']['OTHER_SETTING'], 'changed-during-verify')  # 上書きしていない
        # 手で戻せるよう、書く前の設定は 1 世代の控えに
        self.assertIn(self.h.old, json.loads((self.h.record / 'previous.json').read_text())['original'])
        self.assertFalse((self.h.record / 'attempt.json').exists())

    def test_without_settings_before(self):
        self.h.settings.unlink()
        self.h.request(token('auth'))
        self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'failed')
        self.assertFalse(self.h.settings.exists())  # 無かった状態に戻る
        new = token('good')
        self.h.request(new)
        self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'done')
        self.assertEqual(json.loads(self.h.settings.read_text()), {'env': {'CLAUDE_CODE_OAUTH_TOKEN': new}})

    def test_sigterm_during_verify_restores(self):
        before = self.h.settings.read_bytes()
        self.h.request(token('slow'))
        proc = self.h.start('run', verify_timeout=60)
        for _ in range(200):
            if self.h.core_log.exists():
                break
            time.sleep(0.05)
        time.sleep(0.3)
        proc.send_signal(signal.SIGTERM)
        out = self.h.finished(proc)
        s = self.h.read('status.json')
        self.assertEqual(s['phase'], 'failed', out)
        self.assertIn('止められた', s['message'])
        self.assertEqual(self.h.settings.read_bytes(), before)

    def test_interrupted_run_is_restored_by_the_next(self):
        """書いたあと確かめの前に回が終わった（電源断など）：次の回が前の設定へ戻し、その依頼を failed にする。"""
        before = self.h.settings.read_bytes()
        new = token('good')
        data = json.loads(before)
        data['env']['CLAUDE_CODE_OAUTH_TOKEN'] = new
        wrote = ct.json_bytes(data)
        status = {'version': 1, 'requestId': 'a' * 32, 'phase': 'verifying', 'message': '', 'token': ct.fingerprint(new),
                  'model': None, 'requestedBy': {'userId': 'discord-0001', 'name': '合成'}, 'startedAt': iso(-60),
                  'updatedAt': iso(-60), 'finishedAt': None}
        (self.h.record / 'attempt.json').write_text(json.dumps({'version': 1, 'requestId': 'a' * 32, 'original': before.decode(),
                                                                 'wrote': hashlib.sha256(wrote).hexdigest(), 'status': status}))
        self.h.settings.write_bytes(wrote)
        p = self.h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.h.settings.read_bytes(), before)
        s = self.h.read('status.json')
        self.assertEqual((s['requestId'], s['phase']), ('a' * 32, 'failed'))
        self.assertIn('前の回が途中で終わった', s['message'])
        self.assertFalse((self.h.record / 'attempt.json').exists())
        self.assertTrue(self.h.history()[-1]['recovered'])


class LeftoversTest(Base):
    """前の回が途中で落ちた残り（取り決め §7 の 0）。画面が「進んでいます」で塞がったままにならない。"""

    def status(self, phase):
        s = {'version': 1, 'requestId': 'b' * 32, 'phase': phase, 'message': '', 'token': {'length': 100, 'sha256': '00000000'},
             'model': None, 'requestedBy': {'userId': 'discord-0001', 'name': '合成'}, 'startedAt': iso(-60), 'updatedAt': iso(-60),
             'finishedAt': None}
        (self.h.folder / 'status.json').write_text(json.dumps(s))

    def test_stale_accepted_is_failed_without_change(self):
        before = self.h.settings.read_bytes()
        self.status('accepted')
        self.assertEqual(self.h.tool('run').returncode, 0)
        s = self.h.read('status.json')
        self.assertEqual((s['requestId'], s['phase']), ('b' * 32, 'failed'))
        self.assertIn('Bot の設定は変わっていません', s['message'])
        self.assertEqual(self.h.settings.read_bytes(), before)
        self.assertEqual(self.h.history()[-1]['stale'], 'accepted')

    def test_stale_verifying_asks_to_check(self):
        self.status('verifying')
        self.h.tool('run')
        s = self.h.read('status.json')
        self.assertEqual(s['phase'], 'failed')
        self.assertIn('担当者が確認してください', s['message'])

    def test_stale_status_waits_for_the_lock(self):
        self.status('accepted')
        with self.h.deploy_lock():
            self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'accepted')  # 錠が取れない間は書かない
        self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'failed')

    def test_taken_request_left_behind_is_removed(self):
        (self.h.folder / '.request.json.taken-0a1b2c3d').write_text('{"sealed": "AAAA"}')
        self.h.tool('run')
        self.assertEqual(self.h.leftovers(), [])

    def test_crash_before_writing_is_not_misreported(self):
        """控えを書いた直後、設定を書く前に落ちた：設定は元のまま。「別の変更」とは言わず、1 世代の控えも上書きしない。"""
        before = self.h.settings.read_bytes()
        status = {'version': 1, 'requestId': 'c' * 32, 'phase': 'accepted', 'message': '', 'token': None, 'model': None,
                  'requestedBy': {'userId': 'discord-0001', 'name': '合成'}, 'startedAt': iso(-60), 'updatedAt': iso(-60),
                  'finishedAt': None}
        (self.h.record / 'attempt.json').write_text(json.dumps({'version': 1, 'requestId': 'c' * 32, 'original': before.decode(),
                                                                 'wrote': '0' * 64, 'status': status}))
        self.h.tool('run')
        s = self.h.read('status.json')
        self.assertEqual((s['requestId'], s['phase']), ('c' * 32, 'failed'))
        self.assertIn('Bot の設定は変わっていません', s['message'])
        self.assertNotIn('別の変更', s['message'])
        self.assertEqual(self.h.settings.read_bytes(), before)
        self.assertFalse((self.h.record / 'previous.json').exists())
        self.assertFalse((self.h.record / 'attempt.json').exists())

    def test_answer_without_model_names_passes(self):
        new = token('nomodel')
        self.h.request(new)
        self.h.tool('run')
        s = self.h.read('status.json')
        self.assertEqual((s['phase'], s['model']), ('done', None))
        self.assertTrue(s['message'].endswith('試しの問い合わせで確認しました。'), s['message'])
        self.assertEqual(self.h.current(), new)


class RefuseTest(Base):
    """断る：Bot の設定は 1 バイトも変えない（取り決め §7 の 2）。"""

    def refused(self, words, **kw):
        before = self.h.settings.read_bytes() if self.h.settings.exists() else None
        p = self.h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        s = self.h.read('status.json')
        self.assertEqual(s['phase'], 'refused', s)
        self.assertIn(words, s['message'])
        self.assertIn('Bot の設定は変わっていません', s['message'])
        self.assertEqual(self.h.settings.read_bytes() if self.h.settings.exists() else None, before)
        self.assertEqual(self.h.core_calls(), [])  # 確かめもしない
        self.assertFalse((self.h.folder / 'request.json').exists())
        self.assertEqual(self.h.leftovers(), [])
        return s

    def test_anthropic_settings(self):
        data = json.loads(self.h.settings.read_text())
        data['env']['ANTHROPIC_BASE_URL'] = 'https://example.invalid'
        self.h.settings.write_text(json.dumps(data))
        self.h.tool('keygen')
        self.assertFalse(self.h.host()['accepting'])
        self.assertIn('ANTHROPIC_', self.h.host()['reason'])
        self.h.request(token('good'))
        self.refused('ANTHROPIC_')

    def test_other_login(self):
        (self.h.claude / '.credentials.json').write_text('{}')
        self.h.request(token('good'))
        s = self.refused('.credentials.json')
        self.assertIsNotNone(s['token'])
        self.assertFalse(self.h.host()['accepting'])

    def test_same_token(self):
        self.h.request(self.h.old)
        self.refused('今 Bot の設定に入っているものと同じ')

    def test_other_key(self):
        self.h.request(token('good'), keyFingerprint='0' * 64)
        self.refused('包んだ鍵がホストの今の鍵と違います')

    def test_rotated_key(self):
        value = token('good')
        self.h.request(value)
        self.assertEqual(self.h.tool('keygen', '--rotate').returncode, 0)
        self.refused('包んだ鍵がホストの今の鍵と違います')

    def test_sealed_with_mgf1_sha1(self):
        value = token('good')
        self.h.request(value, sealed=self.h.seal(value, mgf1='sha1'))
        self.refused('開けませんでした')

    def test_fingerprint_mismatch(self):
        self.h.request(token('good'), token={'length': 100, 'sha256': '00000000'})
        self.refused('長さか指紋が、依頼と合いません')

    def test_bad_token_shape(self):
        value = token('good')[:30]
        self.h.request(value, sealed=self.h.seal(value), token={'length': 40, 'sha256': ct.fingerprint(value)['sha256']})
        self.refused('トークンの形が違います')

    def test_old_request(self):
        self.h.request(token('good'), requestedAt=iso(-31 * 60))
        self.refused('30 分以上たっていた')

    def test_future_request(self):
        self.h.request(token('good'), requestedAt=iso(10 * 60))
        self.refused('先すぎる')

    def test_same_id_twice(self):
        rid = secrets.token_hex(16)
        self.h.request(token('good'), rid=rid)
        self.h.tool('run')
        self.h.core_log.unlink()  # 1 回目の確かめの記録（2 回目は確かめもしない）
        self.h.request(token('good'), rid=rid)
        self.refused('前に受け取っています')

    def test_malformed(self):
        for raw, words in ((b'{', 'JSON として読めません'), (b'[]', 'オブジェクトではありません'),
                           (json.dumps({'version': 2}).encode(), 'version'), (b'x' * (ct.MAX_REQUEST_BYTES + 1), 'バイトより大きい')):
            self.h.request(None, raw=raw)
            s = self.refused(words)
            self.assertIsNone(s['requestId'])
            self.assertIsNone(s['token'])

    def test_link_and_folder(self):
        target = self.h.root / 'elsewhere.json'
        target.write_text('{}')
        os.symlink(target, self.h.folder / 'request.json')
        self.refused('ファイルではありません')
        self.assertTrue(target.exists())  # 先はたどらない
        (self.h.folder / 'request.json').mkdir()
        self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'refused')
        self.assertFalse((self.h.folder / 'request.json').exists())  # 取り上げた名前（. で始まる）でよけてある


class LockTest(Base):
    """反映の錠：待たずに握れたときだけ state/ に書く（取り決め §8）。"""

    def test_request_waits_while_the_app_is_swapped(self):
        new = token('good')
        self.h.request(new)
        before = sorted(p.name for p in self.h.folder.iterdir())
        with self.h.deploy_lock():
            p = self.h.tool('run', patience=1)
            # 取れない間は state/ に何も書かない・消さない。依頼は残る（次に起こされたときに受け取る）
            self.assertEqual(sorted(p.name for p in self.h.folder.iterdir()), before)
            self.assertEqual(self.h.current(), self.h.old)
            self.assertIn('依頼を残しました', p.stdout)
        p = self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'done')
        self.assertEqual(self.h.current(), new)

    def test_takes_the_request_once_the_lock_is_free(self):
        new = token('good')
        self.h.request(new)
        held = threading.Event()

        def hold():
            with self.h.deploy_lock():
                held.set()
                time.sleep(1.0)

        t = threading.Thread(target=hold)
        t.start()
        held.wait()
        p = self.h.tool('run', patience=20)
        t.join()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.h.read('status.json')['phase'], 'done')

    def test_final_status_waits_and_is_kept_for_the_next_run(self):
        # 確かめのあとすぐにアプリの入れ替えが始まった（錠が 2 秒握られる）。待てる長さが短ければ記録に残し、次の回が書く
        new = token('hold')
        req = self.h.request(new)
        p = self.h.tool('run', patience=0.5)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.h.current(), new)  # 入れ替えは済んでいる
        self.assertNotEqual(self.h.read('status.json')['phase'], 'done')  # まだ届いていない
        pending = json.loads((self.h.record / 'pending-status.json').read_text())
        self.assertEqual((pending['requestId'], pending['phase']), (req['id'], 'done'))
        time.sleep(2.5)
        self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['phase'], 'done')
        self.assertFalse((self.h.record / 'pending-status.json').exists())
        self.assertNoLeak(new, self.h.old)

    def test_a_new_request_supersedes_the_kept_status(self):
        # 届けられなかった状態が残っている間に次の依頼が来たら、新しい依頼の状態が勝つ（古いもので上書きしない）
        self.h.request(token('hold'))
        self.h.tool('run', patience=0.5)
        self.assertTrue((self.h.record / 'pending-status.json').exists())
        time.sleep(2.5)
        second = self.h.request(token('good'))
        # 次の回の始め（届けられなかった状態を書く所）では錠が取れず、依頼を受け取るときには取れる
        fd = os.open(self.h.lock_path, os.O_WRONLY | os.O_APPEND)
        fcntl.flock(fd, fcntl.LOCK_EX)
        proc = self.h.start('run', patience=20)
        time.sleep(0.5)
        os.close(fd)
        self.h.finished(proc)
        s = self.h.read('status.json')
        self.assertEqual((s['requestId'], s['phase']), (second['id'], 'done'))
        self.assertFalse((self.h.record / 'pending-status.json').exists())
        self.h.tool('run')
        self.assertEqual(self.h.read('status.json')['requestId'], second['id'])

    def test_final_status_waits_for_the_lock(self):
        self.h.request(token('hold'))
        p = self.h.tool('run', patience=20)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.h.read('status.json')['phase'], 'done')
        self.assertFalse((self.h.record / 'pending-status.json').exists())

    def test_declaration_is_not_written_while_locked(self):
        before = (self.h.folder / 'host.json').read_bytes()
        with self.h.deploy_lock():
            p = self.h.tool('run')
        self.assertIn('申告の書き込みを見送りました', p.stdout)
        self.assertEqual((self.h.folder / 'host.json').read_bytes(), before)

    def test_only_one_run_at_a_time(self):
        self.h.request(token('slow'))
        proc = self.h.start('run', verify_timeout=60)
        for _ in range(200):
            if self.h.core_log.exists():
                break
            time.sleep(0.05)
        p = self.h.tool('run')
        self.assertIn('ほかの回が動いている', p.stdout)
        proc.send_signal(signal.SIGTERM)
        self.h.finished(proc)


class OtherCommandsTest(Base):
    def test_retire(self):
        self.h.request(token('good'))
        p = self.h.tool('retire')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertFalse((self.h.folder / 'host.json').exists())
        self.assertFalse((self.h.folder / 'request.json').exists())
        self.assertEqual(self.h.leftovers(), [])
        self.assertEqual(self.h.history()[-1]['phase'], 'withdrawn')
        self.assertEqual(self.h.current(), self.h.old)
        self.assertEqual(self.h.tool('retire').returncode, 0)  # 2 回目も何もしないで終わる

    def test_undo_swaps_with_the_previous(self):
        new = token('good')
        self.h.request(new)
        self.h.tool('run')
        p = self.h.tool('undo')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.h.current(), self.h.old)
        self.assertEqual(self.h.host()['current'], ct.fingerprint(self.h.old))
        p = self.h.tool('undo')
        self.assertEqual(self.h.current(), new)
        self.assertNoLeak(new, self.h.old)

    def test_undo_without_previous(self):
        p = self.h.tool('undo')
        self.assertEqual(p.returncode, 3)
        self.assertIn('控え（previous.json）がありません', p.stdout)

    def test_check_shows_no_token(self):
        p = self.h.tool('check', '--verify')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn(ct.fingerprint(self.h.old)['sha256'], p.stdout)
        self.assertIn('試しの問い合わせ: 通った（claude-opus-5）', p.stdout)
        self.assertIn('申告: 受け付ける', p.stdout)
        self.assertNoLeak(self.h.old)

    def test_no_key(self):
        self.h.key.unlink()
        self.h.tool('run')
        h = self.h.host()
        self.assertFalse(h['accepting'])
        self.assertEqual((h['publicKey'], h['keyFingerprint']), ('', ''))
        self.assertIn('鍵がありません', h['reason'])

    def test_loose_key_permissions(self):
        self.h.key.chmod(0o644)
        self.h.tool('run')
        self.assertFalse(self.h.host()['accepting'])

    def test_folder_link_stops(self):
        shutil.rmtree(self.h.folder)
        (self.h.root / 'other').mkdir()
        os.symlink(self.h.root / 'other', self.h.folder)
        p = self.h.tool('run')
        self.assertEqual(p.returncode, 3)
        self.assertEqual(list((self.h.root / 'other').iterdir()), [])


class FilesTest(unittest.TestCase):
    def read(self, rel):
        return (HERE / rel).read_text(encoding='utf-8')

    def test_deploy_lock_name_matches_the_deploy_tools(self):
        for path in (VPS / 'deploy-image.py', VPS / 'rollback-image.py', HERE.parent / 'updater' / 'app_update.py'):
            self.assertIn(f"'{ct.DEPLOY_LOCK}'", path.read_text(encoding='utf-8'), path.name)

    def test_no_home_written(self):
        for rel in ('claude_token.py', 'install.sh', 'README.md', *(f'systemd/{u.name}' for u in (HERE / 'systemd').iterdir())):
            self.assertNotRegex(self.read(rel), r'/home/[A-Za-z0-9_.-]', rel)
            self.assertNotRegex(self.read(rel), r'/srv/|/opt/', rel)

    def test_no_token_literal(self):
        for rel in ('claude_token.py', 'test_claude_token.py', 'fake_core.py', 'README.md'):
            self.assertNotRegex(self.read(rel), r'sk-ant-oat\d', rel)

    def test_units(self):
        path = self.read('systemd/iyakusai-claude-token.path')
        self.assertIn('PathExists=%h/app/state/claude-token/request.json\n', path)
        self.assertIn('Unit=iyakusai-claude-token.service\n', path)
        run = self.read('systemd/iyakusai-claude-token.service')
        self.assertIn('ExecStart=/usr/bin/python3 -B @TOOL_DIR@/claude_token.py run\n', run)
        self.assertIn('KillMode=mixed\n', run)
        self.assertIn('Type=oneshot\n', run)
        self.assertIn('Unit=iyakusai-claude-token.service\n', self.read('systemd/iyakusai-claude-token.timer'))
        units = next(line.split('=', 1)[1].strip('"') for line in self.read('install.sh').splitlines() if line.startswith('UNITS='))
        self.assertEqual(sorted(units.split()), sorted(u.name for u in (HERE / 'systemd').iterdir()))

    def sandbox(self, tmp):
        tmp = pathlib.Path(tmp)
        home = vt.make_home(tmp, vt.NEW)
        (home / '.iyakusai' / 'claude-bot').mkdir(parents=True)
        tool = tmp / 'tool-dir'
        tool.mkdir()
        shutil.copy2(TOOL, tool)
        for name in ('app-release.py', 'iyakusai_paths.py'):
            shutil.copy2(VPS / name, tool)
        bindir = tmp / 'bin'
        bindir.mkdir()
        calls = tmp / 'calls.txt'
        fakes = {'systemctl': f'echo "systemctl $*" >> {shlex.quote(str(calls))}\n'
                              'if [ "$2" = is-active ]; then echo "${FAKE_ACTIVE:-inactive}"; fi\n',
                 'loginctl': f'echo "loginctl $*" >> {shlex.quote(str(calls))}\necho "${{FAKE_LINGER:-yes}}"\n',
                 'docker': ''}
        for name, body in fakes.items():
            (bindir / name).write_text('#!/bin/sh\n' + body + 'exit 0\n')
            (bindir / name).chmod(0o755)
        env = dict(os.environ, HOME=str(home), PATH=f'{bindir}{os.pathsep}{os.environ["PATH"]}')
        env.pop('XDG_CONFIG_HOME', None)
        return env, home, tool, calls

    def sh(self, env, *args):
        return subprocess.run(['sh', str(HERE / 'install.sh'), *args], env=env, capture_output=True, text=True, timeout=60)

    def test_install_dry_run_changes_nothing(self):
        if os.getuid() == 0:
            self.skipTest('root では units が止まる決まり')
        with tempfile.TemporaryDirectory() as tmp:
            env, home, tool, calls = self.sandbox(tmp)
            self.assertEqual(subprocess.run(['sh', '-n', str(HERE / 'install.sh')]).returncode, 0)
            before = sorted(p.relative_to(home) for p in home.rglob('*'))
            p = self.sh(env, 'units', '--tool-dir', str(tool), '--dry-run')
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertIn('--dry-run：次のことをします', p.stdout)
            self.assertIn(f'+ python3 -B {tool}/claude_token.py keygen', p.stdout)
            self.assertIn('+ systemctl --user enable --now iyakusai-claude-token.path iyakusai-claude-token.timer', p.stdout)
            p = self.sh(env, 'tool', '--tool-dir', str(tool), '--dry-run')
            self.assertEqual(p.returncode, 2)
            self.assertIn('root で流す', p.stderr)
            p = self.sh(env, 'uninstall', '--tool-dir', str(tool), '--dry-run')
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertIn('+ systemctl --user disable --now iyakusai-claude-token.path iyakusai-claude-token.timer', p.stdout)
            self.assertIn(f'+ python3 -B {tool}/claude_token.py retire', p.stdout)
            self.assertEqual(sorted(p.relative_to(home) for p in home.rglob('*')), before)  # 何も作っていない
            made = calls.read_text().splitlines()
            self.assertTrue(all(c.startswith(('systemctl --user is-active', 'loginctl show-user')) for c in made), made)
            for args, words in ((['units'], '使い方'), (['units', '--tool-dir', 'relative/dir'], '絶対パス'),
                                (['uninstall'], '使い方')):
                p = self.sh(env, *args)
                self.assertEqual(p.returncode, 2, args)
                self.assertIn(words, p.stderr, args)
            env['FAKE_ACTIVE'] = 'active'
            p = self.sh(env, 'uninstall', '--tool-dir', str(tool), '--dry-run')
            self.assertEqual(p.returncode, 2)
            self.assertIn('入れ替えの回が動いている', p.stderr)


def tearDownModule():
    if _KEY.get('root'):
        shutil.rmtree(_KEY['root'], ignore_errors=True)


if __name__ == '__main__':
    unittest.main()
