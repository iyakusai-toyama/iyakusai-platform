#!/usr/bin/env python3
"""ops/updater の試験（2026-12-11）。Linux で流す：python3 -B -m unittest test_app_update -v

試験の中で、本物の git で小さいリポジトリ（main とマージの PR）を作り、偽の GitHub API（ローカルの HTTP）を立てる。
docker は ops/vps/fake_docker.py。app-release.py・deploy-image.py は ops/vps の本物を流す（止めている間の state/ の比べも本物）。
家は ops/vps/test_ops.py と同じ偽の家（配置 new）。本番には触らない。"""
import argparse, contextlib, datetime, http.server, json, os, pathlib, shlex, shutil, signal, sqlite3, stat, subprocess, sys
import tempfile, threading, time, unittest, urllib.parse
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
VPS = HERE.parent / 'vps'
sys.path.insert(0, str(VPS))
sys.path.insert(0, str(HERE))
import app_update as au  # noqa: E402
import test_ops as vt  # noqa: E402  偽の家・アプリのフォルダ・議事録の DB を作る関数だけを使う

TOOL = HERE / 'app_update.py'
RELEASE = VPS / 'app-release.py'
FAKE_DOCKER = VPS / 'fake_docker.py'
# 試験の git は利用者の設定を読まない
GIT_ENV = {'GIT_AUTHOR_NAME': 'test', 'GIT_AUTHOR_EMAIL': 'test@localhost', 'GIT_COMMITTER_NAME': 'test',
           'GIT_COMMITTER_EMAIL': 'test@localhost', 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}
BASE_FILES = {'app/deploy/unified/Dockerfile': 'FROM scratch\n', 'app/src/rental-web/index.html': 'v1\n',
              'app/src/pwa/sw.js': 'v1\n', 'app/src/server/pwa/push.ts': 'v1\n', 'app/src/server/index.ts': 'v1\n',
              '.github/workflows/ci.yml': 'name: CI\n'}
TODAY = lambda: datetime.date.today().strftime('%Y%m%d')  # noqa: E731


def git(*args, cwd=None):
    p = subprocess.run(['git', *args], cwd=cwd, capture_output=True, text=True, env=dict(os.environ, **GIT_ENV))
    if p.returncode:
        raise AssertionError(f'git {args}: {p.stderr}')
    return p.stdout.strip()


class Origin:
    """GitHub の代わりの、試験の中の小さいリポジトリ。main に PR をマージする。"""

    def __init__(self, root):
        self.path = pathlib.Path(root) / 'origin'
        git('init', '-q', '-b', 'main', str(self.path))
        self.base = self.commit('最初', BASE_FILES)

    def write(self, files):
        for name, text in files.items():
            p = self.path / name
            if text is None:
                p.unlink()
                continue
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text)

    def commit(self, message, files):
        self.write(files)
        git('add', '-A', cwd=self.path)
        git('commit', '-q', '--allow-empty', '-m', message, cwd=self.path)
        return git('rev-parse', 'HEAD', cwd=self.path)

    def merge_pr(self, number, title, files):
        git('checkout', '-q', '-b', f'pr{number}', cwd=self.path)
        self.commit(title, files)
        git('checkout', '-q', 'main', cwd=self.path)
        git('merge', '-q', '--no-ff', f'pr{number}', '-m', f'Merge pull request #{number} from org/pr{number}', '-m', title,
            cwd=self.path)
        return git('rev-parse', 'HEAD', cwd=self.path)

    def squash(self, number, title, files):
        return self.commit(f'{title} (#{number})', files)

    def reset(self, commit):
        git('reset', '-q', '--hard', commit, cwd=self.path)


class FakeGitHub:
    """GitHub の Actions の API（/repos/<repo>/actions/runs）の代わり。commit ごとに実行の一覧を返す。"""

    def __init__(self):
        self.runs = {}
        self.calls = []
        self.after_call = None
        gh = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                url = urllib.parse.urlsplit(self.path)
                query = urllib.parse.parse_qs(url.query)
                gh.calls.append((url.path, query))
                sha = query.get('head_sha', [''])[0]
                runs = gh.runs.get(sha, [])
                if runs == 'error':
                    self.send_response(500)
                    self.end_headers()
                    return
                body = json.dumps({'total_count': len(runs), 'workflow_runs': runs}).encode()
                if gh.after_call:  # 答えを返す前に（道具が答えを受け取った時点で、仕掛けが済んでいるように）
                    gh.after_call(len(gh.calls))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'

    def ci(self, sha, status='completed', conclusion='success', path=au.CI_WORKFLOW, event='push'):
        self.runs[sha] = [{'head_sha': sha, 'event': event, 'head_branch': 'main', 'path': path, 'status': status,
                           'conclusion': conclusion if status == 'completed' else None,
                           'created_at': '2026-12-11T00:00:00Z', 'run_number': 1, 'run_attempt': 1}]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Host:
    """偽の本番の家：配置 new・アプリのフォルダ（state/・config/）・偽の docker（今の版は current の commit から作った版）。"""

    def __init__(self, root, origin, github, current, hooks=None):
        self.root = pathlib.Path(root)
        self.root.mkdir(parents=True)
        self.origin, self.github = origin, github
        self.home = vt.make_home(self.root, vt.NEW)
        self.app = vt.make_app_folder(self.home / 'app')
        vt.make_minutes(self.app)
        bindir = self.root / 'bin'
        bindir.mkdir()
        (bindir / 'docker').write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} -B {shlex.quote(str(FAKE_DOCKER))} "$@"\n')
        (bindir / 'docker').chmod(0o755)
        self.docker_state = self.root / 'docker.json'
        self.docker_state.write_text(json.dumps({
            'images': {vt.BEFORE: {'id': vt.BEFORE_ID, 'revision': current, 'dist': vt.DIST_BEFORE}},
            'running': vt.BEFORE, 'running_id': vt.BEFORE_ID, 'status': 'running', 'hooks': hooks or {}, 'calls': []}))
        self.env = dict(os.environ, HOME=str(self.home), PATH=f'{bindir}{os.pathsep}{os.environ.get("PATH", "")}',
                        FAKE_DOCKER_STATE=str(self.docker_state), no_proxy='127.0.0.1,localhost', NO_PROXY='127.0.0.1,localhost',
                        **GIT_ENV)
        self.updates = self.app / 'state' / 'updates'
        self.record = self.home / '.iyakusai' / 'app-updates'

    def args(self, command, wait_max=5, extra=()):
        return [sys.executable, '-B', str(TOOL), command, '--release', str(RELEASE), '--git-url', str(self.origin.path),
                '--api-url', self.github.url, '--wait-interval', '0.2', '--wait-max', str(wait_max), *extra]

    def tool(self, command, wait_max=5, timeout=300, extra=()):
        return subprocess.run(self.args(command, wait_max, extra), env=self.env, capture_output=True, text=True, timeout=timeout,
                              stdin=subprocess.DEVNULL)

    def start(self, command, wait_max=5):
        """流したままにする（出力はファイルへ。パイプが詰まって止まらないように）。"""
        out = open(self.root / f'{command}.out', 'w')
        proc = subprocess.Popen(self.args(command, wait_max), env=self.env, stdout=out, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL)
        out.close()
        return proc

    def finish(self, proc):
        proc.wait(timeout=300)
        return (self.root / 'run.out').read_text()

    def wait_for_phase(self, phase):
        for _ in range(300):
            with contextlib.suppress(FileNotFoundError, ValueError):
                if self.read('status.json')['phase'] == phase:
                    return
            time.sleep(0.1)
        raise AssertionError(f'{phase} にならない')

    def request(self, commit, rid='1' * 32, raw=None, **over):
        self.updates.mkdir(mode=0o700, exist_ok=True)
        body = {'version': 1, 'id': rid, 'kind': 'update', 'commit': commit, 'requestedAt': '2026-12-11T10:00:00.000Z',
                'requestedBy': {'userId': 'discord-0001', 'name': '合成の委員'}}
        body.update(over)
        data = raw if raw is not None else json.dumps(body, ensure_ascii=False).encode()
        tmp = self.updates / '.request.json.tmp'
        tmp.write_bytes(data)
        tmp.chmod(0o600)
        os.replace(tmp, self.updates / 'request.json')

    def ask_refresh(self, raw=None):
        """画面の［今すぐ確かめる］：アプリが確認の依頼（refresh.json）を置く（取り決め §13）。"""
        self.updates.mkdir(mode=0o700, exist_ok=True)
        body = {'version': 1, 'requestedAt': '2026-12-11T10:00:00.000Z', 'requestedBy': {'userId': 'discord-0001', 'name': '合成の委員'}}
        tmp = self.updates / '.refresh.json.tmp'
        tmp.write_bytes(raw if raw is not None else json.dumps(body, ensure_ascii=False).encode())
        tmp.chmod(0o600)
        os.replace(tmp, self.updates / 'refresh.json')

    def read(self, name):
        return json.loads((self.updates / name).read_text())

    def docker(self):
        return json.loads(self.docker_state.read_text())

    def history(self):
        p = self.record / 'history.jsonl'
        return [json.loads(line) for line in p.read_text().splitlines()] if p.exists() else []

    def run_logs(self):
        runs = sorted((self.record / 'runs').iterdir()) if (self.record / 'runs').is_dir() else []
        return [(d / 'log.txt').read_text() if (d / 'log.txt').exists() else '' for d in runs]

    def phases(self):
        """回の記録に残った状態の移り変わり（最後の回）。"""
        logs = self.run_logs()
        return [line.split('状態: ', 1)[1].split(':', 1)[0] for line in logs[-1].splitlines() if '状態: ' in line] if logs else []

    def set_busy(self, busy):
        db = sqlite3.connect(self.app / 'state' / 'mailbox' / 'minutes.sqlite3')
        if busy:
            db.execute("insert into meetings values ('busy', 'transcribe_run')")
        else:
            db.execute("delete from meetings where id = 'busy'")
        db.commit()
        db.close()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='app-update-')
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.origin = Origin(self.root)
        self.github = FakeGitHub()
        self.addCleanup(self.github.close)

    def host(self, current, hooks=None):
        return Host(self.root / f'host{len(list(self.root.glob("host*")))}', self.origin, self.github, current, hooks)

    def two_prs(self):
        pr1 = self.origin.merge_pr(1, '物品画面の手直し', {'app/src/rental-web/index.html': 'v2\n'})
        pr2 = self.origin.merge_pr(2, 'サーバーの手直し', {'app/src/server/index.ts': 'v2\n'})
        return pr1, pr2

    def assert_refused(self, h, words, rid='1' * 32):
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'refused', st)
        self.assertIn(words, st['message'])
        self.assertEqual(st['requestId'], rid)
        self.assertIsNotNone(st['finishedAt'])
        self.assertFalse((h.updates / 'request.json').exists())
        self.assertNotIn('built', h.docker())  # 作っていない
        self.assertEqual(h.docker()['running'], vt.BEFORE)
        self.assertFalse((h.home / 'app-updates').exists())  # キットを作っていない
        self.assertEqual(h.history()[-1]['decision'], 'refused')
        return st


class JudgeTest(Base):
    """依頼の commit・CI・今の版の判定。どれも本番（偽の docker）を変えずに refused。"""

    def test_not_the_head_of_main(self):
        pr1, pr2 = self.two_prs()
        self.github.ci(pr1)
        self.github.ci(pr2)
        h = self.host(self.origin.base)
        h.request(pr1)
        p = h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assert_refused(h, '読み直して')
        self.assertEqual(self.github.calls, [(f'/repos/{au.REPO}/actions/runs', {
            'head_sha': [pr2], 'event': ['push'], 'branch': ['main'], 'per_page': ['100']})])  # 終わったあとの一覧の分だけ

    def test_ci_not_success(self):
        _, head = self.two_prs()
        cases = [({'status': 'in_progress'}, 'まだ終わっていません'),
                 ({'status': 'queued'}, 'まだ終わっていません'),
                 ({'conclusion': 'failure'}, '通っていない'),
                 ({'conclusion': 'cancelled'}, '通っていない'),
                 ({'path': '.github/workflows/pages.yml'}, '読めませんでした'),  # ほかの workflow の成功は数えない
                 ({'event': 'pull_request'}, '読めませんでした'),
                 (None, '読めませんでした'),  # 実行が無い
                 ('error', '読めませんでした')]  # API が 500
        for i, (ci, words) in enumerate(cases):
            with self.subTest(ci=ci):
                if ci == 'error':
                    self.github.runs[head] = 'error'
                elif ci is None:
                    self.github.runs.pop(head, None)
                else:
                    self.github.ci(head, **ci)
                h = self.host(self.origin.base)
                h.request(head)
                h.tool('run')
                self.assert_refused(h, words)

    def test_same_or_older_than_now(self):
        pr1, pr2 = self.two_prs()
        self.github.ci(pr1)
        self.github.ci(pr2)
        h = self.host(pr2)
        h.request(pr2)
        h.tool('run')
        self.assert_refused(h, '同じ')
        # 道具が pr2 を取ったあとで main が pr1 へ戻された（今の版のほうが新しい）
        self.origin.reset(pr1)
        h.request(pr1, rid='2' * 32)
        h.tool('run')
        self.assert_refused(h, '古い', rid='2' * 32)

    def test_current_not_in_the_flow_of_main(self):
        pr1, pr2 = self.two_prs()
        h = self.host(pr2)
        self.github.ci(pr2)
        h.tool('refresh')  # pr2 を取っておく
        self.origin.reset(pr1)
        other = self.origin.merge_pr(3, '別の流れ', {'app/src/server/index.ts': 'v3\n'})
        self.github.ci(other)
        h.request(other)
        h.tool('run')
        self.assert_refused(h, 'main の流れにありません')
        # 今の版のコミットを道具が一度も見ていない
        h2 = self.host('f' * 40)
        h2.request(other)
        h2.tool('run')
        self.assert_refused(h2, '履歴にありません')

    def test_unknown_current_version(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host('not-a-commit')
        h.request(head)
        h.tool('run')
        self.assert_refused(h, 'コミットが分かりません')

    def test_malformed_requests(self):
        _, head = self.two_prs()
        self.github.ci(head)
        good = {'version': 1, 'id': '3' * 32, 'kind': 'update', 'commit': head, 'requestedAt': '2026-12-11T10:00:00Z',
                'requestedBy': {'userId': 'discord-1', 'name': '合成'}}
        cases = [
            ('JSON でない', b'{not json', None),
            ('配列', b'[]', None),
            ('version が true', dict(good, version=True), '3' * 32),
            ('version 2', dict(good, version=2), '3' * 32),
            ('id が大文字', dict(good, id='A' * 32), None),
            ('id にパス', dict(good, id='../' + 'a' * 29), None),
            ('kind が rollback', dict(good, kind='rollback'), '3' * 32),
            ('commit が短い', dict(good, commit=head[:39]), '3' * 32),
            ('commit が大文字', dict(good, commit=head.upper()), '3' * 32),
            ('commit にパスとオプション', dict(good, commit='--upload-pack=touch x;' + head), '3' * 32),
            ('commit が先頭の別名', dict(good, commit='main'), '3' * 32),
            ('時刻が無い', {k: v for k, v in good.items() if k != 'requestedAt'}, '3' * 32),
            ('requestedBy が無い', {k: v for k, v in good.items() if k != 'requestedBy'}, '3' * 32),
            ('userId が数', dict(good, requestedBy={'userId': 1, 'name': 'x'}), '3' * 32),
            ('大きすぎる', dict(good, pad='x' * 20000), None),
        ]
        h = self.host(self.origin.base)
        for name, body, rid in cases:
            with self.subTest(name):
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                h.request(None, raw=raw)
                p = h.tool('run')
                self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
                st = h.read('status.json')
                self.assertEqual(st['phase'], 'refused', (name, st))
                self.assertIn('形が正しくない', st['message'])
                self.assertEqual(st['requestId'], rid)
                self.assertFalse((h.updates / 'request.json').exists())
        self.assertNotIn('built', h.docker())
        self.assertEqual(len(h.history()), len(cases))

    def test_link_or_folder_instead_of_a_request(self):
        _, head = self.two_prs()
        h = self.host(self.origin.base)
        secret = self.root / 'outside.txt'
        secret.write_text('外のファイル\n')
        h.updates.mkdir(mode=0o700)
        os.symlink(secret, h.updates / 'request.json')
        h.tool('run')
        self.assertEqual(h.read('status.json')['phase'], 'refused')
        self.assertFalse(os.path.lexists(h.updates / 'request.json'))
        self.assertEqual(secret.read_text(), '外のファイル\n')  # リンクの先は読まず、消さない
        self.assertNotIn('外のファイル', (self.root / h.history()[-1]['runDir'] / 'request.json').read_text())
        (h.updates / 'request.json').mkdir()
        h.tool('run')
        self.assertEqual(h.read('status.json')['phase'], 'refused')
        self.assertFalse(os.path.lexists(h.updates / 'request.json'))  # よけた（次の回が同じものを拾わない）

    def test_the_same_id_twice(self):
        _, head = self.two_prs()
        h = self.host(head)
        h.request(head)
        h.tool('run')
        self.assert_refused(h, '同じ')
        h.request(head)
        h.tool('run')
        st = self.assert_refused(h, '前に受け取って')
        self.assertEqual(st['requestId'], '1' * 32)

    def test_updates_folder_replaced_by_a_link(self):
        # コンテナは state/ の中を書けるので、updates を家のほかの場所へのリンクに替えられる。たどらずに止まる
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        elsewhere = self.root / 'elsewhere'
        elsewhere.mkdir()
        (elsewhere / 'request.json').write_text(json.dumps({'version': 1}))
        os.symlink(elsewhere, h.updates)
        for command in ('run', 'refresh'):
            p = h.tool(command)
            self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
            self.assertIn('フォルダではありません', p.stdout)
        self.assertEqual(sorted(x.name for x in elsewhere.iterdir()), ['request.json'])
        self.assertNotIn('built', h.docker())


class UpdateTest(Base):
    """判定を通った依頼：待つ・作る・入れ替える。入れ替えは本物の app-release.py・deploy-image.py（docker は偽物）。"""

    def test_update_end_to_end(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        # 偽の docker の仕掛けで、アプリを止めている間（create のあと＝deploy-image.py が state/ を比べる窓の中）と、
        # 起動のときの status.json を読み、止めている間に refresh を流す
        read_status = {'exec': [sys.executable, '-c', f'import sys; sys.stdout.write(open({str(h.updates / "status.json")!r}).read())']}
        state = h.docker()
        state['hooks'] = {'create': [read_status, {'exec': h.args('refresh')}], 'start': [read_status]}
        h.docker_state.write_text(json.dumps(state))
        h.request(head)
        p = h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        st = h.read('status.json')
        tag = f'iyakusai-app:auto-{TODAY()}-{head[:12]}'
        self.assertEqual(st['phase'], 'done', st)
        self.assertEqual(st['to'], {'tag': tag, 'commit': head})
        self.assertEqual(st['from'], {'tag': vt.BEFORE, 'commit': self.origin.base})
        self.assertEqual(st['requestedBy'], {'userId': 'discord-0001', 'name': '合成の委員'})
        self.assertEqual(h.phases(), ['accepted', 'building', 'deploying', 'done'])
        docker = h.docker()
        self.assertEqual((docker['running'], docker['status']), (tag, 'running'))
        self.assertEqual(docker['built'], [tag])
        self.assertEqual(vt.env_tag(h.app), tag)
        # 止めている間（create のあと・start の前）の status.json は deploying のまま。その間の refresh は書かずに見送る
        stop_status, refresh, start_status = docker['exec_results']
        self.assertEqual(json.loads(stop_status['out'])['phase'], 'deploying')
        self.assertEqual(json.loads(start_status['out']), json.loads(stop_status['out']))
        self.assertEqual(refresh['rc'], 0, refresh['out'])
        self.assertIn('見送りました', refresh['out'])
        kit = pathlib.Path(h.history()[-1]['kit'])
        self.assertEqual(kit, h.home / 'app-updates' / f'{TODAY()}-{head[:12]}')
        self.assertTrue((kit / 'deployment-result.json').exists())
        self.assertEqual((kit / 'commit.txt').read_text().strip(), head)
        # 終わったあとの一覧：今の版が main の先頭
        av = h.read('available.json')
        self.assertEqual(av['current'], {'tag': tag, 'commit': head})
        self.assertFalse(av['updatable'])
        self.assertIn('同じ', av['reason'])
        # 置き場の決まり：フォルダ 0700・ファイル 0600。記録はコンテナの外
        self.assertEqual(stat.S_IMODE(h.updates.stat().st_mode), 0o700)
        for name in ('status.json', 'available.json'):
            self.assertEqual(stat.S_IMODE((h.updates / name).stat().st_mode), 0o600)
        self.assertEqual(sorted(x.name for x in h.updates.iterdir()), ['available.json', 'status.json'])
        last = h.history()[-1]
        self.assertEqual((last['phase'], last['decision'], last['tag']), ('done', 'accepted', tag))
        self.assertEqual(last['request']['commit'], head)

    def test_wait_while_minutes_are_busy(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.set_busy(True)
        h.request(head)
        proc = h.start('run', wait_max=120)
        self.addCleanup(lambda: proc.poll() is None and proc.kill())
        h.wait_for_phase('waiting')
        self.assertIn('議事録', h.read('status.json')['message'])
        # 待っている間は反映の錠を握らない（AI の手の反映を止めない）。一覧を書く一瞬だけ握るので、何度か試す。
        # この道具の実行の錠は握ったまま（refresh の timer は見送る）
        free = 0
        for _ in range(20):
            with au.flocked(h.app / au.DEPLOY_LOCK, 0) as got:
                free += got
            time.sleep(0.05)
        self.assertGreater(free, 10)
        with au.flocked(h.record / 'run.lock', 0) as got:
            self.assertFalse(got)
        self.assertNotIn('built', h.docker())
        h.set_busy(False)
        out = h.finish(proc)
        self.assertEqual(proc.returncode, 0, out)
        self.assertEqual(h.read('status.json')['phase'], 'done', out)
        self.assertEqual(h.phases()[:2], ['accepted', 'waiting'])
        self.assertEqual(h.phases()[-3:], ['building', 'deploying', 'done'])

    def test_wait_gives_up(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.set_busy(True)
        h.request(head)
        p = h.tool('run', wait_max=1)
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'failed', p.stdout)
        self.assertIn('待っても終わらなかった', st['message'])
        self.assertNotIn('built', h.docker())
        self.assertEqual(h.docker()['running'], vt.BEFORE)

    def test_main_moves_while_waiting(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.set_busy(True)
        h.request(head)
        proc = h.start('run', wait_max=120)
        self.addCleanup(lambda: proc.poll() is None and proc.kill())
        h.wait_for_phase('waiting')
        newer = self.origin.merge_pr(3, '待っている間の変更', {'app/src/server/index.ts': 'v3\n'})
        self.github.ci(newer)
        out = h.finish(proc)
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'refused', out)
        self.assertIn('待っている間に main', st['message'])
        self.assertNotIn('built', h.docker())

    def test_stopped_while_waiting(self):
        # systemd の停止（SIGTERM）：待っている間なら取りやめる（本番は変わらない）
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.set_busy(True)
        h.request(head)
        proc = h.start('run', wait_max=120)
        self.addCleanup(lambda: proc.poll() is None and proc.kill())
        h.wait_for_phase('waiting')
        proc.send_signal(signal.SIGTERM)
        out = h.finish(proc)
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'failed', out)
        self.assertIn('取りやめました', st['message'])
        self.assertNotIn('built', h.docker())
        self.assertEqual(h.history()[-1]['phase'], 'failed')

    def test_stopped_while_switching_finishes_the_switch(self):
        # 入れ替えの途中の SIGTERM（KillMode=mixed で道具だけに届く）では、deploy-image.py を最後まで流してから終わる
        _, head = self.two_prs()
        self.github.ci(head)
        pidfile = self.root / 'run.pid'
        kill = f'while [ ! -s {shlex.quote(str(pidfile))} ]; do sleep 0.05; done; kill -TERM "$(cat {shlex.quote(str(pidfile))})"'
        h = self.host(self.origin.base, hooks={'create': [{'exec': ['sh', '-c', kill]}]})
        h.request(head)
        proc = h.start('run')
        self.addCleanup(lambda: proc.poll() is None and proc.kill())
        pidfile.write_text(str(proc.pid))
        out = h.finish(proc)
        self.assertEqual(h.docker()['exec_results'][0]['rc'], 0)
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'done', out)
        self.assertIn('最後まで流しました', out)
        self.assertEqual(h.docker()['running'], st['to']['tag'])

    def test_automatic_rollback_is_reported(self):
        _, head = self.two_prs()
        self.github.ci(head)
        # 新しい版が起動のときに既存の表を消す → deploy-image.py が確かめで外して前の版へ戻す
        h = self.host(self.origin.base, hooks={'start': [{'sql': 'drop table messages'}]})
        h.request(head)
        h.tool('run')
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'failed')
        self.assertIn('前の版に戻りました', st['message'])
        self.assertEqual(h.docker()['running'], vt.BEFORE)
        self.assertEqual(vt.env_tag(h.app), vt.BEFORE)
        self.assertTrue((pathlib.Path(h.history()[-1]['kit']) / 'rollback.json').exists())
        self.assertEqual(h.phases(), ['accepted', 'building', 'deploying', 'failed'])
        self.assertTrue(h.read('available.json')['updatable'])  # 戻ったので、まだ新しい版が出せる

    def test_build_failure(self):
        self.two_prs()
        head = self.origin.merge_pr(3, 'Dockerfile を消す', {'app/deploy/unified/Dockerfile': None})
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.request(head)
        h.tool('run')
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'failed')
        self.assertIn('作れませんでした', st['message'])
        self.assertEqual(h.docker()['running'], vt.BEFORE)
        self.assertNotIn('deploying', h.phases())

    def test_requests_written_while_running_are_picked_up(self):
        # path ユニットは動いている間の変化を溜めない。終わる前に読み直して、残っていれば続けて処理する
        _, head = self.two_prs()
        self.github.ci(head, status='in_progress')
        h = self.host(self.origin.base)

        def after_call(n):
            if n == 1:  # 1 件目（CI がまだ）を判定している間に CI が終わり、アプリが次の依頼を書いた
                self.github.ci(head)
                h.request(head, rid='2' * 32)
        self.github.after_call = after_call
        h.request(head)
        p = h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual([(e['requestId'], e['phase']) for e in h.history()], [('1' * 32, 'refused'), ('2' * 32, 'done')])
        self.assertEqual(h.read('status.json')['requestId'], '2' * 32)


class CancelTest(Base):
    """取り消し（取り決めの §14）。アプリは、道具がまだ取り上げていない request.json を消して取り消す。道具の取り上げは
    rename の 1 回なので、アプリの消す操作とどちらか一方だけが成功する。時間に頼らず、同じプロセスで道具を呼んで間に差し込む。"""

    def updater(self, h):
        a = argparse.Namespace(git_url=str(self.origin.path), api_url=self.github.url, release=str(RELEASE),
                               wait_interval=0.2, wait_max=5, refresh_lock_wait=5)
        return au.Updater(a, {'IY_HOME': str(h.home), 'IY_APP': str(h.app)}, lambda line: None)

    def test_withdrawn_before_the_tool_takes_it(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.tool('refresh')
        h.request(head)
        os.unlink(h.updates / 'request.json')  # アプリの取り消し
        # 前の回が取り上げた直後に落ちて残した名前（. で始まる）は、依頼として拾わない
        leftover = h.updates / '.request.json.taken-0badc0de'
        leftover.write_text(json.dumps({'version': 1, 'id': '5' * 32, 'kind': 'update', 'commit': head,
                                        'requestedAt': '2026-12-11T10:00:00Z',
                                        'requestedBy': {'userId': 'discord-0001', 'name': '合成の委員'}}))
        p = h.tool('run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertFalse((h.updates / 'status.json').exists())  # 何も受け取っていない
        self.assertEqual(h.history(), [])
        self.assertNotIn('built', h.docker())
        self.assertEqual(h.docker()['running'], vt.BEFORE)
        self.assertTrue(leftover.exists())

    def test_taken_before_the_app_withdraws_it(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.request(head)
        u = self.updater(h)
        tried = []
        real_read_at = au.read_at

        def withdraw_then_read(dfd, name, limit):
            if name.startswith('.request.json.taken-'):
                # 道具が取り上げた直後（読む前）に、アプリが取り消そうとする
                try:
                    os.unlink(h.updates / 'request.json')
                    tried.append('消せた')
                except FileNotFoundError:
                    tried.append('見つからない')
            return real_read_at(dfd, name, limit)

        with mock.patch.dict(os.environ, h.env), mock.patch.object(au, 'read_at', withdraw_then_read):
            job = u.take_request()
            self.assertEqual(tried, ['見つからない'])  # 取り消しは効かない（アプリは「受け付けられた」と出す）
            self.assertEqual(job.request['commit'], head)
            st = h.read('status.json')
            self.assertEqual((st['phase'], st['requestId']), ('accepted', '1' * 32))
            self.assertEqual([x.name for x in h.updates.iterdir()], ['status.json'])  # 取り上げた名前も消した
            # 取り上げた依頼は最後まで進む
            u.process(job)
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'done', st)
        self.assertEqual([(e['requestId'], e['phase']) for e in h.history()], [('1' * 32, 'done')])


class PruneTest(Base):
    """古いキットの片付け（取り決め §15）。試験の家の ~/app-updates/（偽の置き場）で、残すもの・消すものを確かめる。"""

    def run_on(self, h, tag):
        """偽の docker で、tag の版が動いていることにする。"""
        state = h.docker()
        state['images'][tag] = {'id': 'sha256:' + 'd' * 64, 'revision': self.origin.base, 'dist': vt.DIST_BEFORE}
        state['running'], state['running_id'] = tag, 'sha256:' + 'd' * 64
        h.docker_state.write_text(json.dumps(state))

    def kit(self, h, name, days, baseline=None, plan=True):
        d = h.home / 'app-updates' / name
        d.mkdir(parents=True)
        (d / 'src.tar.gz').write_bytes(b'x' * 1000)
        (d / 'build-src').mkdir()
        (d / 'build-src' / 'README.md').write_text('合成\n')
        if plan:
            (d / 'plan.json').write_text(json.dumps({'tag': f'iyakusai-app:auto-{name[:21]}',
                                                    'baseline': baseline or 'iyakusai-app:manual-20261101-0123456789ab'}))
        self.age(d, days)
        return d

    def age(self, path, days):
        t = time.time() - days * 86400
        os.utime(path, (t, t), follow_symlinks=False)

    def kits(self, h):
        return sorted(p.name for p in (h.home / 'app-updates').iterdir())

    def prune(self, h, *extra):
        return subprocess.run(h.args('prune') + list(extra), env=h.env, capture_output=True, text=True, timeout=300,
                              stdin=subprocess.DEVNULL)

    def setup_kits(self, h):
        """今の版・戻し先・同じ版の 2 つ目・直近 3 個・古いもの 3 個と、キットでないもの。"""
        self.run_on(h, 'iyakusai-app:auto-20261103-333333333333')
        self.kit(h, '20261100-000000000000', 50, plan=False)                     # 古い（plan.json も無い）
        self.kit(h, '20261101-111111111111', 40)                                 # 古い
        self.kit(h, '20261102-222222222222', 39)                                 # 戻し先
        self.kit(h, '20261103-333333333333', 38, baseline='iyakusai-app:auto-20261102-222222222222')  # 今の版
        self.kit(h, '20261103-333333333333-2', 45, plan=False)                   # 今の版と同じ commit の 2 つ目
        self.kit(h, '20261104-444444444444', 37)                                 # 古い
        for i, days in ((5, 3), (6, 2.5), (7, 2)):                               # 直近 3 個（1 日より前）
            self.kit(h, f'2026110{i}-{str(i) * 12}', days)
        kits = h.home / 'app-updates'
        (kits / 'notes').mkdir()                                                 # キットの名前の形でない
        (kits / '20261110-aaaaaaaaaaaa').write_text('ファイル\n')               # フォルダでない
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'keep.txt').write_text('外のファイル\n')
        os.symlink(outside, kits / '20261111-bbbbbbbbbbbb')                     # リンク（たどらない）
        for p in kits.iterdir():
            if p.name in ('notes', '20261110-aaaaaaaaaaaa', '20261111-bbbbbbbbbbbb'):
                self.age(p, 60)
        return outside

    KEPT = ['20261102-222222222222', '20261103-333333333333', '20261103-333333333333-2', '20261105-555555555555',
            '20261106-666666666666', '20261107-777777777777', '20261110-aaaaaaaaaaaa', '20261111-bbbbbbbbbbbb', 'notes']
    REMOVED = ['20261100-000000000000', '20261101-111111111111', '20261104-444444444444']

    def test_refresh_keeps_the_current_its_rollback_target_and_the_recent(self):
        h = self.host(self.origin.base)
        outside = self.setup_kits(h)
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertTrue((h.updates / 'available.json').exists())  # 一覧はいつもどおり書く
        self.assertEqual(self.kits(h), self.KEPT)
        self.assertEqual((outside / 'keep.txt').read_text(), '外のファイル\n')
        pruned = [json.loads(line) for line in (h.record / 'pruned.jsonl').read_text().splitlines()]
        self.assertEqual([e['kit'] for e in pruned], self.REMOVED)
        self.assertEqual(pruned[1]['tag'], 'iyakusai-app:auto-20261101-111111111111')
        self.assertIsNone(pruned[0]['tag'])  # plan.json が無かった
        self.assertTrue(all(e['bytes'] > 1000 and e['current'] == 'iyakusai-app:auto-20261103-333333333333' for e in pruned))
        self.assertEqual(stat.S_IMODE((h.record / 'pruned.jsonl').stat().st_mode), 0o600)
        # 2 回目は何も消さない
        h.tool('refresh')
        self.assertEqual(self.kits(h), self.KEPT)
        self.assertEqual(len((h.record / 'pruned.jsonl').read_text().splitlines()), 3)

    def test_the_usual_shape_keeps_three(self):
        # いちばん普通の形：今の版がいちばん新しく、戻し先がその次。直近 3 個は今の版と戻し先も数に入るので、残るのは 3 個
        h = self.host(self.origin.base)
        self.run_on(h, 'iyakusai-app:auto-20261106-666666666666')
        for i, days in ((1, 9), (2, 8), (3, 7), (4, 6)):
            self.kit(h, f'2026110{i}-{str(i) * 12}', days)
        self.kit(h, '20261105-555555555555', 5)
        self.kit(h, '20261106-666666666666', 4, baseline='iyakusai-app:auto-20261105-555555555555')
        self.prune(h)
        self.assertEqual(self.kits(h), ['20261104-444444444444', '20261105-555555555555', '20261106-666666666666'])

    def test_dry_run_only_says(self):
        h = self.host(self.origin.base)
        self.setup_kits(h)
        p = self.prune(h, '--dry-run')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('残す 20261103-333333333333（いま動いている版のキット', p.stdout)
        self.assertIn('残す 20261102-222222222222（いま動いている版の戻し先', p.stdout)
        self.assertIn('残す 20261107-777777777777（直近 3 個のキット）', p.stdout)
        self.assertIn('消す 20261101-111111111111（古いキット）', p.stdout)
        self.assertIn('残す notes（この道具のキットではない', p.stdout)
        self.assertIn('何も消していません', p.stdout)
        self.assertEqual(self.kits(h), sorted(self.KEPT + self.REMOVED))
        self.assertFalse((h.record / 'pruned.jsonl').exists())
        # dry-run でないものは消す
        p = self.prune(h)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.kits(h), self.KEPT)

    def test_young_kits_stay(self):
        h = self.host(self.origin.base)
        self.run_on(h, 'iyakusai-app:manual-20261201-0123456789ab')  # 手で出した版（この置き場にキットが無い）
        names = [f'2026120{i}-{str(i) * 12}' for i in range(1, 6)]
        for i, name in enumerate(names):
            self.kit(h, name, 0.5 - i * 0.01)
        self.prune(h)
        self.assertEqual(self.kits(h), names)  # 1 日以内に触ったものは消さない
        for i, name in enumerate(names):
            self.age(h.home / 'app-updates' / name, 2 - i * 0.01)
        self.prune(h)
        self.assertEqual(self.kits(h), names[2:])  # 直近 3 個だけ残る

    def test_nothing_is_removed_when_unsure(self):
        h = self.host(self.origin.base)
        self.setup_kits(h)
        everything = sorted(self.KEPT + self.REMOVED)
        # 反映の錠が取れない（入れ替えか、キットの rollback-image.py を手で流している途中）
        with au.flocked(h.app / au.DEPLOY_LOCK, 0) as got:
            self.assertTrue(got)
            p = self.prune(h)
        self.assertIn('キットの片付けを見送りました', p.stdout)
        self.assertEqual(self.kits(h), everything)
        # 更新の回が動いている
        h.record.mkdir(parents=True, exist_ok=True)
        with au.flocked(h.record / 'run.lock', 0) as got:
            self.assertTrue(got)
            p = self.prune(h)
        self.assertIn('更新の回が動いているので、キットの片付けを見送りました', p.stdout)
        self.assertEqual(self.kits(h), everything)
        # 今の版が読めない（今の版のキットを見分けられない）
        state = h.docker()
        state['images']['other:latest'] = state['images'][state['running']]
        state['running'] = 'other:latest'
        h.docker_state.write_text(json.dumps(state))
        p = self.prune(h)
        self.assertIn('今の版を読めないので', p.stdout)
        self.assertEqual(self.kits(h), everything)
        # 置き場がリンク
        self.run_on(h, 'iyakusai-app:auto-20261103-333333333333')
        moved = self.root / 'moved-kits'
        shutil.move(h.home / 'app-updates', moved)
        os.symlink(moved, h.home / 'app-updates')
        p = self.prune(h)
        self.assertIn('リンクなど', p.stdout)
        self.assertEqual(sorted(x.name for x in moved.iterdir()), everything)

    def test_the_kit_of_a_button_update_is_kept(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.request(head)
        h.tool('run')
        st = h.read('status.json')
        self.assertEqual(st['phase'], 'done', st)
        made = pathlib.Path(h.history()[-1]['kit'])
        self.age(made, 30)  # 本物の plan.json（deploy-image.py が書く）の tag で、今の版と見分ける
        self.kit(h, '20261101-111111111111', 40)
        for i, days in ((5, 3), (6, 2.5), (7, 2)):
            self.kit(h, f'2026110{i}-{str(i) * 12}', days)
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.kits(h), sorted([made.name, '20261105-555555555555', '20261106-666666666666',
                                               '20261107-777777777777']))


class ManualDeployTest(Base):
    """AI が手で流す反映（app-release.py deploy）の途中に refresh の timer が動いても、state/ に書かない。"""

    def deploy_by_hand(self, hooks):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        kit = self.root / 'manual-kit'
        kit.mkdir()
        git('archive', '--format=tar.gz', '-o', str(kit / 'src.tar.gz'), head, cwd=self.origin.path)
        tag = 'iyakusai-app:manual-20261211-' + head[:12]
        run = lambda *a: subprocess.run([sys.executable, '-B', str(RELEASE), *a], env=h.env, capture_output=True, text=True,  # noqa: E731
                                        timeout=300, stdin=subprocess.DEVNULL)
        p = run('build', '--kit', str(kit), '--commit', head, '--tag', tag, '--src-sha256', au.sha256(kit / 'src.tar.gz'))
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        state = h.docker()
        state['hooks'] = hooks(h)
        h.docker_state.write_text(json.dumps(state))
        p = run('deploy', '--kit', str(kit), '--commit', head, '--tag', tag, '--expect', vt.BEFORE)
        return h, kit, tag, p

    def test_refresh_during_the_switch_does_not_write(self):
        h, kit, tag, p = self.deploy_by_hand(lambda h: {'create': [{'exec': h.args('refresh')}]})
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertTrue((kit / 'deployment-result.json').exists())
        refresh, = h.docker()['exec_results']
        self.assertIn('反映の錠が取れない', refresh['out'])
        self.assertFalse((h.updates / 'available.json').exists())
        self.assertEqual(h.docker()['running'], tag)
        # 錠が空けば書く
        h.tool('refresh')
        self.assertEqual(h.read('available.json')['current']['tag'], tag)

    def test_a_write_while_stopped_is_caught(self):
        # 対照：止めている間に state/updates/ へ書くと、deploy-image.py が見つけて前の版へ戻す（だから書かない）
        h, kit, tag, p = self.deploy_by_hand(
            lambda h: {'create': [{'write': 'state/updates/available.json', 'text': '{}\n'}]})
        self.assertNotEqual(p.returncode, 0)
        self.assertTrue((kit / 'rollback.json').exists())
        self.assertEqual(h.docker()['running'], vt.BEFORE)


class RefreshTest(Base):
    def test_available(self):
        pr1, pr2 = self.two_prs()
        pr3 = self.origin.squash(3, 'Service Worker の手直し', {'app/src/pwa/sw.js': 'v2\n'})
        head = self.origin.commit('直接のコミット', {'README.md': 'x\n'})
        self.github.ci(head)
        h = self.host(self.origin.base)
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        av = h.read('available.json')
        self.assertEqual(av['version'], 1)
        self.assertEqual(av['current'], {'tag': vt.BEFORE, 'commit': self.origin.base})
        self.assertEqual(av['main']['commit'], head)
        self.assertEqual(av['main']['ci'], 'success')
        self.assertRegex(av['main']['committedAt'], r'^\d{4}-\d{2}-\d{2}T')
        self.assertTrue(av['updatable'])
        self.assertEqual(av['reason'], '')
        self.assertEqual(av['changes'], [
            {'commit': head, 'pr': None, 'title': '直接のコミット'},
            {'commit': pr3, 'pr': 3, 'title': 'Service Worker の手直し'},
            {'commit': pr2, 'pr': 2, 'title': 'サーバーの手直し'},
            {'commit': pr1, 'pr': 1, 'title': '物品画面の手直し'}])
        self.assertTrue(av['rentalChanged'])
        self.assertTrue(av['swChanged'])
        # 依頼を rename で取り上げることを申告する（無い＝それより前の道具。アプリはこれがあるときだけ取り消しを出す）
        self.assertIs(av['cancellable'], True)
        # 物品画面も Service Worker も変わらない範囲
        h2 = self.host(pr1)
        self.github.ci(head, conclusion='failure')
        h2.tool('refresh')
        av = h2.read('available.json')
        self.assertFalse(av['rentalChanged'])
        self.assertTrue(av['swChanged'])
        self.assertFalse(av['updatable'])
        self.assertIn('通っていない', av['reason'])
        self.assertEqual(av['main']['ci'], 'failure')

    def test_skip_when_a_lock_is_held(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.record.mkdir(parents=True)
        for lock, words in ((h.app / au.DEPLOY_LOCK, '反映の錠が取れない'), (h.record / 'run.lock', '更新の回が動いている')):
            with self.subTest(lock.name), au.flocked(lock, 0) as got:
                self.assertTrue(got)
                p = h.tool('refresh')
                self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
                self.assertIn(words, p.stdout)
                self.assertFalse(h.updates.exists() and (h.updates / 'available.json').exists())
        h.tool('refresh')
        self.assertTrue(h.read('available.json')['updatable'])

    def test_github_unreachable(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.tool('refresh')
        self.assertTrue(h.read('available.json')['updatable'])
        shutil.move(self.origin.path, self.root / 'gone')  # GitHub に届かない
        self.github.runs[head] = 'error'
        h.tool('refresh')
        av = h.read('available.json')
        self.assertFalse(av['updatable'])
        self.assertIn('GitHub から main を取れませんでした', av['reason'])
        self.assertEqual(av['main']['commit'], head)  # 前に取った main
        self.assertEqual(av['main']['ci'], 'unknown')
        h2 = self.host(self.origin.base)  # 一度も取れていない家は書かない
        h2.tool('refresh')
        self.assertFalse(h2.updates.exists())

    def test_stale_unfinished_status_is_closed(self):
        _, head = self.two_prs()
        h = self.host(self.origin.base)
        h.updates.mkdir(mode=0o700)
        stale = {'version': 1, 'requestId': '4' * 32, 'phase': 'waiting', 'message': '待っています', 'from': {}, 'to': None,
                 'requestedBy': {'userId': 'x', 'name': 'y'}, 'startedAt': 'a', 'updatedAt': 'a', 'finishedAt': None}
        (h.updates / 'status.json').write_text(json.dumps(stale))
        h.tool('refresh')
        st = h.read('status.json')
        self.assertEqual((st['phase'], st['requestId']), ('failed', '4' * 32))
        self.assertIn('途中で終わりました', st['message'])
        self.assertIsNotNone(st['finishedAt'])
        self.assertEqual(h.history()[-1]['stale'], 'waiting')
        # 終わった状態は変えない
        h.tool('refresh')
        self.assertEqual(len(h.history()), 1)


class RefreshRequestTest(Base):
    """画面の［今すぐ確かめる］（refresh.json・取り決め §13）。"""

    def test_taken_and_the_list_written(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.ask_refresh()
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('画面から確認の依頼を受け取りました（合成の委員）', p.stdout)
        self.assertFalse((h.updates / 'refresh.json').exists())
        av = h.read('available.json')
        self.assertTrue(av['refreshRequests'])  # この道具は確認の依頼を受け取る（画面はこれを見てボタンを出す）
        self.assertEqual(av['main']['commit'], head)
        self.assertTrue(av['updatable'])
        self.assertEqual(sorted(p.name for p in h.updates.iterdir()), ['available.json'])  # 一時ファイルも残さない

    def test_right_after_a_check_github_is_not_asked(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.tool('refresh')
        first = h.read('available.json')
        calls = len(self.github.calls)
        h.ask_refresh()
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('確かめたばかり', p.stdout)
        self.assertFalse((h.updates / 'refresh.json').exists())  # 受け取って消す（path ユニットが起こし続けない）
        self.assertEqual(len(self.github.calls), calls)
        self.assertEqual(h.read('available.json')['checkedAt'], first['checkedAt'])
        # 1 分たっていれば確かめ直す
        first['checkedAt'] = '2026-12-11T00:00:00Z'
        (h.updates / 'available.json').write_text(json.dumps(first))
        h.ask_refresh()
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertGreater(len(self.github.calls), calls)
        self.assertNotEqual(h.read('available.json')['checkedAt'], '2026-12-11T00:00:00Z')

    def test_left_while_the_app_is_being_switched(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.ask_refresh()
        with au.flocked(h.app / au.DEPLOY_LOCK, 0) as got:
            self.assertTrue(got)
            p = h.tool('refresh', extra=('--refresh-lock-wait', '0.5'))
            self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
            self.assertIn('入れ替えが終わらない', p.stdout)
            self.assertTrue((h.updates / 'refresh.json').exists())  # 入れ替えの最中の state/ は変えない
            self.assertFalse((h.updates / 'available.json').exists())
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertFalse((h.updates / 'refresh.json').exists())
        self.assertTrue(h.read('available.json')['refreshRequests'])

    def test_taken_while_a_run_goes_on_and_left_to_the_run(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.record.mkdir(parents=True)
        h.ask_refresh()
        with au.flocked(h.record / 'run.lock', 0) as got:
            self.assertTrue(got)
            p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('更新の回が動いている', p.stdout)  # 一覧は回の最後に書き直される
        self.assertFalse((h.updates / 'refresh.json').exists())

    def test_a_link_or_a_folder_is_taken_without_following_it(self):
        _, head = self.two_prs()
        self.github.ci(head)
        h = self.host(self.origin.base)
        h.updates.mkdir(mode=0o700)
        outside = self.root / 'outside.txt'
        outside.write_text('家のほかの場所\n')
        os.symlink(outside, h.updates / 'refresh.json')
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('名前は読めません', p.stdout)
        self.assertFalse(os.path.lexists(h.updates / 'refresh.json'))
        self.assertEqual(outside.read_text(), '家のほかの場所\n')  # リンクの先は触らない
        self.assertTrue(h.read('available.json')['refreshRequests'])
        (h.updates / 'refresh.json').mkdir()
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertFalse((h.updates / 'refresh.json').exists())
        self.assertEqual(len(list(h.updates.glob('.refresh.json.rejected-*'))), 1)  # 消せないフォルダはよける
        # 中身の形が違っても、あることだけを使う（名前は記録の行を崩さない形で写す）
        h.ask_refresh(raw=json.dumps({'requestedBy': {'name': '合成\n行を崩す'}}).encode())
        (h.updates / 'available.json').unlink()
        p = h.tool('refresh')
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn('（合成 行を崩す）', p.stdout)
        self.assertTrue(h.read('available.json')['refreshRequests'])


class PartsTest(unittest.TestCase):
    def test_parse_request(self):
        good = {'version': 1, 'id': 'a' * 32, 'kind': 'update', 'commit': 'b' * 40, 'requestedAt': '2026-12-11T01:02:03.456Z',
                'requestedBy': {'userId': 'discord-1', 'name': ''}, 'extra': 'ignored'}
        req, problem = au.parse_request(json.dumps(good).encode())
        self.assertIsNone(problem)
        self.assertEqual(req, {'id': 'a' * 32, 'commit': 'b' * 40, 'requestedAt': '2026-12-11T01:02:03.456Z',
                               'requestedBy': {'userId': 'discord-1', 'name': ''}})
        for at in ('2026-12-11T10:00:00+09:00', '2026-12-11T10:00Z'):
            self.assertIsNone(au.parse_request(json.dumps(dict(good, requestedAt=at)).encode())[1])
        for bad in (dict(good, requestedAt='昨日'), dict(good, requestedBy={'userId': '', 'name': 'x'}),
                    dict(good, requestedBy={'userId': 'x', 'name': 'n' * 201}), dict(good, commit='b' * 40 + '\n')):
            self.assertIsNotNone(au.parse_request(json.dumps(bad).encode())[1], bad)
        self.assertIsNotNone(au.parse_request(b'\xff\xfe')[1])

    def test_pick_ci_state(self):
        sha = 'c' * 40
        run = lambda **k: dict({'head_sha': sha, 'event': 'push', 'head_branch': 'main', 'path': au.CI_WORKFLOW,  # noqa: E731
                                'status': 'completed', 'conclusion': 'success', 'created_at': '2026-12-11T00:00:00Z'}, **k)
        self.assertEqual(au.pick_ci_state({'workflow_runs': [run(path=au.CI_WORKFLOW + '@refs/heads/main')]}, sha), 'success')
        self.assertEqual(au.pick_ci_state({'workflow_runs': [run(head_branch='feat')]}, sha), 'unknown')
        self.assertEqual(au.pick_ci_state({'workflow_runs': [run(head_sha='d' * 40)]}, sha), 'unknown')
        # いちばん新しい実行で決める（流し直しの途中なら pending）
        newer = run(status='in_progress', conclusion=None, created_at='2026-12-11T01:00:00Z')
        self.assertEqual(au.pick_ci_state({'workflow_runs': [run(), newer]}, sha), 'pending')
        self.assertEqual(au.pick_ci_state({'workflow_runs': [run(conclusion='skipped')]}, sha), 'failure')
        self.assertEqual(au.pick_ci_state({'message': 'API rate limit exceeded'}, sha), 'unknown')
        self.assertEqual(au.pick_ci_state([], sha), 'unknown')

    def test_parse_changes(self):
        text = ('a' * 40 + '\x1fMerge pull request #12 from org/feat\x1f\n題その一\n\n本文\x1e\n'
                + 'b' * 40 + '\x1f小さな直し (#13)\x1f\x1e\n'
                + 'c' * 40 + '\x1fMerge pull request #14 from org/x\x1f\x1e\n'
                + 'd' * 40 + '\x1fただのコミット\x1f\x1e\n')
        self.assertEqual(au.parse_changes(text), [
            {'commit': 'a' * 40, 'pr': 12, 'title': '題その一'},
            {'commit': 'b' * 40, 'pr': 13, 'title': '小さな直し'},
            {'commit': 'c' * 40, 'pr': 14, 'title': 'Merge pull request #14 from org/x'},
            {'commit': 'd' * 40, 'pr': None, 'title': 'ただのコミット'}])

    def test_duration_text(self):
        self.assertEqual(au.duration_text(21600), '6 時間')
        self.assertEqual(au.duration_text(600), '10 分')
        self.assertEqual(au.duration_text(0.2), '0.2 秒')


class FilesTest(unittest.TestCase):
    def read(self, rel):
        return (HERE / rel).read_text(encoding='utf-8')

    def test_deploy_lock_name_matches_the_deploy_tools(self):
        for name in ('deploy-image.py', 'rollback-image.py'):
            self.assertIn(f"'{au.DEPLOY_LOCK}'", (VPS / name).read_text(encoding='utf-8'), name)

    def test_no_home_written(self):
        for rel in ('app_update.py', 'install.sh', *(f'systemd/{u.name}' for u in (HERE / 'systemd').iterdir())):
            self.assertNotRegex(self.read(rel), r'/home/[A-Za-z0-9_.-]', rel)

    def test_units(self):
        path = self.read('systemd/iyakusai-app-update.path')
        self.assertIn('PathExists=%h/app/state/updates/request.json\n', path)
        self.assertIn('Unit=iyakusai-app-update.service\n', path)
        run = self.read('systemd/iyakusai-app-update.service')
        self.assertIn('ExecStart=/usr/bin/python3 -B @TOOL_DIR@/app_update.py run\n', run)
        self.assertIn('KillMode=mixed\n', run)
        self.assertIn('Type=oneshot\n', run)
        self.assertIn('ExecStart=/usr/bin/python3 -B @TOOL_DIR@/app_update.py refresh\n',
                      self.read('systemd/iyakusai-app-update-refresh.service'))
        self.assertIn('Unit=iyakusai-app-update-refresh.service\n', self.read('systemd/iyakusai-app-update-refresh.timer'))
        # 画面の［今すぐ確かめる］：確認の依頼があれば、timer と同じ service を起こす（§13）
        ask = self.read('systemd/iyakusai-app-update-refresh.path')
        self.assertIn('PathExists=%h/app/state/updates/refresh.json\n', ask)
        self.assertIn('Unit=iyakusai-app-update-refresh.service\n', ask)
        # ユニットは install.sh が置く 5 つだけ
        units = next(line.split('=', 1)[1].strip('"') for line in self.read('install.sh').splitlines() if line.startswith('UNITS='))
        self.assertEqual(sorted(units.split()), sorted(u.name for u in (HERE / 'systemd').iterdir()))
        # 道具の置き場の場所（ホストのフォルダの名前）はリポジトリに書かない。置くときに --tool-dir で渡す
        for rel in ('install.sh', 'README.md', *(f'systemd/{u.name}' for u in (HERE / 'systemd').iterdir())):
            self.assertNotRegex(self.read(rel), r'/srv/|/opt/', rel)

    def sandbox(self, tmp):
        """置き方の試験の砂場：偽の家（配置 new）・道具の置き場（ops/vps の道具と app_update.py）・偽の systemctl など。"""
        tmp = pathlib.Path(tmp)
        home = vt.make_home(tmp, vt.NEW)
        tool = tmp / 'tool-dir'
        tool.mkdir()
        shutil.copy2(HERE / 'app_update.py', tool)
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
            self.assertIn('+ systemctl --user enable --now iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer', p.stdout)
            p = self.sh(env, 'tool', '--tool-dir', str(tool), '--dry-run')
            self.assertEqual(p.returncode, 2)
            self.assertIn('root で流す', p.stderr)
            p = self.sh(env, 'uninstall', '--dry-run')
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertIn('+ systemctl --user disable --now iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer', p.stdout)
            self.assertEqual(sorted(p.relative_to(home) for p in home.rglob('*')), before)  # 何も作っていない
            made = calls.read_text().splitlines()
            self.assertTrue(all(c.startswith(('systemctl --user is-active', 'loginctl show-user')) for c in made), made)
            for args, words in ((['units'], '使い方'), (['units', '--tool-dir', 'relative/dir'], '絶対パス'),
                                (['units', '--tool-dir', str(tool) + '/a b'], '使えない文字'), (['nonsense'], '使い方')):
                with self.subTest(args):
                    p = self.sh(env, *args, '--dry-run')
                    self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
                    self.assertIn(words, p.stderr)

    def test_install_units_and_uninstall(self):
        if os.getuid() == 0:
            self.skipTest('root では units が止まる決まり')
        with tempfile.TemporaryDirectory() as tmp:
            env, home, tool, calls = self.sandbox(tmp)
            p = self.sh(env, 'units', '--tool-dir', str(tool))
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            unit_dir = home / '.config' / 'systemd' / 'user'
            self.assertEqual(sorted(u.name for u in unit_dir.iterdir()), sorted(u.name for u in (HERE / 'systemd').iterdir()))
            run = (unit_dir / 'iyakusai-app-update.service').read_text()
            self.assertIn(f'ExecStart=/usr/bin/python3 -B {tool}/app_update.py run\n', run)
            self.assertNotIn('@TOOL_DIR@', ''.join(u.read_text() for u in unit_dir.iterdir()))
            self.assertEqual(stat.S_IMODE((unit_dir / 'iyakusai-app-update.path').stat().st_mode), 0o644)
            made = calls.read_text().splitlines()
            for c in ('systemctl --user daemon-reload',
                      'systemctl --user enable --now iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer',
                      'systemctl --user start iyakusai-app-update-refresh.service'):
                self.assertIn(c, made)
            # 2 回目は置き直さない
            p = self.sh(env, 'units', '--tool-dir', str(tool))
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertNotIn('+ install', p.stdout)
            # 置き場の app_update.py がこのフォルダの版と違う・lingering が無い、なら止まる
            (tool / 'app_update.py').write_text('# 別の版\n')
            p = self.sh(env, 'units', '--tool-dir', str(tool))
            self.assertEqual(p.returncode, 2)
            self.assertIn('版と違う', p.stderr)
            shutil.copy2(HERE / 'app_update.py', tool)
            p = self.sh(dict(env, FAKE_LINGER='no'), 'units', '--tool-dir', str(tool))
            self.assertEqual(p.returncode, 2)
            self.assertIn('lingering', p.stderr)
            # 回が動いている間は外さない
            p = self.sh(dict(env, FAKE_ACTIVE='activating'), 'uninstall')
            self.assertEqual(p.returncode, 2)
            self.assertTrue(all(u.exists() for u in unit_dir.iterdir()))
            p = self.sh(env, 'uninstall')
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertEqual(list(unit_dir.iterdir()), [])
            self.assertIn('systemctl --user disable --now iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer',
                          calls.read_text().splitlines())
            self.assertTrue((tool / 'app_update.py').exists())  # 道具は残す


if __name__ == '__main__':
    unittest.main()
