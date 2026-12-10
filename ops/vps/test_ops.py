#!/usr/bin/env python3
"""ops/vps の試験（2026-11-10）。Linux で流す（pwd を使うため）：python3 -B -m unittest test_ops -v
偽の家（配置 new・試験の中だけ足す 2 つ目の形・両方・途中まで・無し）を一時フォルダに作る。docker は偽物に差し替える。
本番には触らない。"""
import contextlib, hashlib, importlib.util, io, json, os, pathlib, shlex, shutil, sqlite3, subprocess, sys, tarfile, tempfile, unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import iyakusai_paths as ip  # noqa: E402

spec = importlib.util.spec_from_file_location('app_release', HERE / 'app-release.py')
ar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ar)

NEW = {'core': 'core', 'app': 'app'}
# 配置の形が 2 つあるときの判定（両方そろう・取り違え）を試すための、試験の中だけの形
OTHER = {'core': 'other-core', 'app': 'other/app', 'worker': 'other-worker'}
COMMIT = 'a' * 40
TAG = 'iyakusai-app:test-20261110-aaaaaaaaaaaa'
EXPECT = 'iyakusai-app:before-20261110-bbbbbbbbbbbb'
REAL_RUN = subprocess.run  # 試験の中で ar.subprocess.run（同じモジュール）を差し替えるので、本物を控える


def make_home(root, *layouts, partial=None):
    home = pathlib.Path(root) / 'home'
    home.mkdir()
    for rel in layouts:
        (home / rel['core']).mkdir(parents=True)
        (home / rel['core'] / 'core-supervisor.conf').write_text('[supervisord]\n')
        (home / rel['app']).mkdir(parents=True)
        (home / rel['app'] / 'compose.yaml').write_text('services: {}\n')
    if partial:
        (home / partial['core']).mkdir(parents=True)
    return home


@contextlib.contextmanager
def second_layout():
    ip.LAYOUTS['other'] = OTHER
    try:
        yield
    finally:
        del ip.LAYOUTS['other']


def make_minutes(app, meetings=(), suggestions=(), uploading=0):
    mb = app / 'state' / 'mailbox'
    (mb / 'minutes-audio').mkdir(parents=True)
    db = sqlite3.connect(mb / 'minutes.sqlite3')
    db.execute('create table meetings (id text, stage text)')
    db.execute('create table meeting_suggestions (meeting_id text, status text)')
    db.executemany('insert into meetings values (?, ?)', [(f'm{i}', s) for i, s in enumerate(meetings)])
    # 案は (状態, 会議の段) か状態だけ（会議は下書き）
    for i, s in enumerate(suggestions):
        status, stage = s if isinstance(s, tuple) else (s, 'draft')
        db.execute('insert into meetings values (?, ?)', (f's{i}', stage))
        db.execute('insert into meeting_suggestions values (?, ?)', (f's{i}', status))
    db.commit()
    db.close()
    for i in range(uploading):
        (mb / 'minutes-audio' / f'rec{i}.webm.uploading').write_bytes(b'x')
    (mb / 'minutes-audio' / 'done.webm').write_bytes(b'x')


class FakeDocker:
    def __init__(self, image=EXPECT, revision=COMMIT):
        self.image, self.revision, self.calls = image, revision, []

    def __call__(self, args, cwd=None):
        self.calls.append(list(args))
        if args[:2] == ['docker', 'inspect']:
            return self.image
        if args[:3] == ['docker', 'image', 'inspect']:
            return self.revision
        if args[:2] == ['docker', 'build']:
            return 'sha256:feedface'
        if args[0] == 'tar':
            REAL_RUN(args, check=True)
            return ''
        raise AssertionError(f'思わぬコマンド {args}')


class PathsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def test_new_layout(self):
        home = make_home(self.tmp.name, NEW)
        p = ip.resolve(home)
        self.assertEqual(p['IY_LAYOUT'], 'new')
        self.assertEqual(p['IY_APP'], str(home / 'app'))
        self.assertEqual(p['IY_SUPCONF'], str(home / 'core' / 'core-supervisor.conf'))
        self.assertEqual(p['IY_BOTLOG'], str(home / 'core' / 'run' / 'bot.log'))
        self.assertEqual(p['IY_WORKER'], str(home / 'minutes-worker'))
        self.assertEqual(p['IY_MINUTES_DB'], str(home / 'app/state/mailbox/minutes.sqlite3'))

    def test_second_layout(self):
        with second_layout():
            home = make_home(self.tmp.name, OTHER)
            p = ip.resolve(home)
        self.assertEqual(p['IY_LAYOUT'], 'other')
        self.assertEqual(p['IY_APP'], str(home / 'other/app'))
        self.assertEqual(p['IY_SUPCONF'], str(home / 'other-core/core-supervisor.conf'))
        self.assertEqual(p['IY_WORKER'], str(home / 'other-worker'))
        self.assertEqual(p['IY_BOT_PY'], str(home / 'iyakusai/venv/bin/python'))

    def test_both_layouts_stop(self):
        with second_layout():
            home = make_home(self.tmp.name, NEW, OTHER)
            with self.assertRaisesRegex(ip.LayoutError, '両方'):
                ip.resolve(home)

    def test_only_new_layout_is_built_in(self):
        self.assertEqual(sorted(ip.LAYOUTS), ['new'])

    def test_none_and_partial_stop(self):
        home = make_home(self.tmp.name, partial=NEW)
        with self.assertRaisesRegex(ip.LayoutError, '途中まで.*new'):
            ip.resolve(home)
        (home / 'core').rmdir()
        with self.assertRaisesRegex(ip.LayoutError, '見つからない'):
            ip.resolve(home)

    def test_user_mismatch_stops(self):
        home = make_home(self.tmp.name, NEW)
        real = os.getuid
        os.getuid = lambda: 0 if real() else 65534  # root か nobody（どちらもたいてい居る）
        try:
            try:
                ip.pwd.getpwuid(os.getuid())
            except KeyError:
                self.skipTest('別の UID の利用者が無い')
            with self.assertRaisesRegex(ip.LayoutError, '持ち主'):
                ip.resolve(home)
            self.assertEqual(ip.resolve(home, check_user=False)['IY_LAYOUT'], 'new')
        finally:
            os.getuid = real

    def test_shell_output_and_exit_code(self):
        root = pathlib.Path(self.tmp.name) / 'a b'
        root.mkdir()
        home = make_home(root, NEW)
        env = dict(os.environ, HOME=str(home))
        out = subprocess.run([sys.executable, '-B', str(HERE / 'iyakusai_paths.py'), '--shell'], env=env,
                             capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        got = dict(line.split('=', 1) for line in out.stdout.splitlines())
        self.assertEqual(got['IY_LAYOUT'], 'new')
        # シェルで読めること（空白を含む家でも）
        sh = subprocess.run(['bash', '-c', f'eval "$({sys.executable} -B {HERE / "iyakusai_paths.py"} --shell)"; echo "$IY_APP"'],
                            env=env, capture_output=True, text=True)
        self.assertEqual(sh.stdout.strip(), str(home / 'app'))
        (home / 'core/core-supervisor.conf').unlink()
        bad = subprocess.run([sys.executable, '-B', str(HERE / 'iyakusai_paths.py')], env=env, capture_output=True, text=True)
        self.assertEqual(bad.returncode, 2)
        self.assertIn('止めました', bad.stderr)


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = make_home(self.tmp.name, NEW)
        self.app = self.home / 'app'
        self.kit = self.home / 'test-app-20261110'
        self.kit.mkdir()
        self.docker = FakeDocker()
        self.out = []
        self.orig_run, self.orig_sub = ar.run, ar.subprocess.run
        ar.run = self.docker
        self.deploy_calls = []

        def fake_sub(args, cwd=None, **kw):
            self.deploy_calls.append((list(args), cwd))
            return subprocess.CompletedProcess(args, 0)
        ar.subprocess.run = fake_sub
        self.addCleanup(self.restore)

    def restore(self):
        ar.run, ar.subprocess.run = self.orig_run, self.orig_sub

    def main(self, *argv):
        return ar.main(list(argv), out=self.out.append, resolve=lambda: ip.resolve(self.home, check_user=False))

    def test_check_passes_when_idle(self):
        make_minutes(self.app, meetings=['done', 'failed'], suggestions=['done'])
        self.assertEqual(self.main('check', '--expect', EXPECT), 0, self.out)
        self.assertIn('配置: new', self.out[0])
        self.assertIn('通った', self.out[-1])

    def test_check_stops_on_other_version(self):
        make_minutes(self.app)
        self.docker.image = 'iyakusai-app:someone-else'
        self.assertEqual(self.main('check', '--expect', EXPECT), 2)

    def test_check_stops_when_busy_or_uploading(self):
        make_minutes(self.app, meetings=['transcribe_run'])
        self.assertEqual(self.main('check', '--expect', EXPECT), 3)
        self.tearDown_minutes()
        make_minutes(self.app, suggestions=['wait'])
        self.assertEqual(self.main('check', '--expect', EXPECT), 3)
        self.tearDown_minutes()
        make_minutes(self.app, uploading=1)
        self.assertEqual(self.main('check', '--expect', EXPECT), 3)

    def test_check_ignores_guesses_left_waiting_on_confirmed_minutes(self):
        # 確定した会議の待ちは処理役が拾わない＝数えない。処理中は会議の段に関係なく数える（2026-11-24）
        make_minutes(self.app, suggestions=[('wait', 'confirmed'), ('done', 'draft')])
        self.assertEqual(self.main('check', '--expect', EXPECT), 0, self.out)
        self.tearDown_minutes()
        make_minutes(self.app, suggestions=[('run', 'confirmed')])
        self.assertEqual(self.main('check', '--expect', EXPECT), 3)

    def tearDown_minutes(self):
        import shutil
        shutil.rmtree(self.app / 'state')

    def test_deploy_copies_tools_and_runs_deploy_image(self):
        make_minutes(self.app)
        rc = self.main('deploy', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--expect', EXPECT)
        self.assertEqual(rc, 0, self.out)
        for name, want in ar.TOOLS.items():
            self.assertEqual(hashlib.sha256((self.kit / name).read_bytes()).hexdigest(), want)
        (args, cwd), = self.deploy_calls
        self.assertEqual(args[1:], [str(self.kit / 'deploy-image.py'), str(self.app), TAG, COMMIT])
        self.assertEqual(pathlib.Path(cwd), self.kit)

    def test_deploy_stops_before_running(self):
        make_minutes(self.app, meetings=['summarize_wait'])
        self.assertEqual(self.main('deploy', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--expect', EXPECT), 3)
        self.assertEqual(self.deploy_calls, [])
        self.assertFalse((self.kit / 'deploy-image.py').exists())
        self.tearDown_minutes()
        make_minutes(self.app)
        self.docker.revision = 'b' * 40
        self.assertEqual(self.main('deploy', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--expect', EXPECT), 4)
        self.docker.revision = COMMIT
        (self.kit / 'rollback-image.py').write_text('# 別の道具\n')
        self.assertEqual(self.main('deploy', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--expect', EXPECT), 4)
        self.assertIn('上書きしない', self.out[-1])
        self.assertEqual(self.deploy_calls, [])
        self.assertEqual(self.main('deploy', '--kit', str(self.kit), '--commit', COMMIT, '--tag', EXPECT, '--expect', EXPECT), 4)

    def test_build_checks_sha_and_revision(self):
        src = self.tmp.name + '/src'
        os.makedirs(src + '/app/deploy/unified')
        pathlib.Path(src + '/app/deploy/unified/Dockerfile').write_text('FROM scratch\n')
        with tarfile.open(self.kit / 'src.tar.gz', 'w:gz') as t:
            t.add(src + '/app', arcname='app')
        sha = hashlib.sha256((self.kit / 'src.tar.gz').read_bytes()).hexdigest()
        self.assertEqual(self.main('build', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--src-sha256', '0' * 64), 4)
        self.assertEqual(self.main('build', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--src-sha256', sha), 0, self.out)
        self.assertEqual((self.kit / 'commit.txt').read_text().strip(), COMMIT)
        build = [c for c in self.docker.calls if c[:2] == ['docker', 'build']][0]
        self.assertIn(f'GIT_COMMIT={COMMIT}', build)
        self.assertTrue((self.kit / 'build-src/app/deploy/unified/Dockerfile').is_file())
        self.docker.revision = 'c' * 40
        self.assertEqual(self.main('build', '--kit', str(self.kit), '--commit', COMMIT, '--tag', TAG, '--src-sha256', sha), 4)


# ---- deploy-image.py を偽の docker（fake_docker.py）と偽のアプリのフォルダで流す（2026-12-11） ----
FAKE_DOCKER = HERE / 'fake_docker.py'
# 前の版と比べるときだけ：前の deploy-image.py の場所。この PR の最初のコミットの ops/vps/deploy-image.py が本番の 9ffa89ba… と同じ
OLD_DEPLOY_IMAGE = os.environ.get('OPS_OLD_DEPLOY_IMAGE')
BEFORE = 'iyakusai-app:before-20261211-bbbbbbbbbbbb'
CANDIDATE = 'iyakusai-app:candidate-20261211-aaaaaaaaaaaa'
BEFORE_ID, CANDIDATE_ID = 'sha256:' + 'b' * 64, 'sha256:' + 'c' * 64
DIST_BEFORE = {'server/index.js': '1' * 64, 'client/index.html': '2' * 64}
# 前の版は「この版の新しいファイル」server/http/content-disposition.js を見ていた。前の版と比べるときも通るように入れておく
DIST_CANDIDATE = {'server/index.js': '3' * 64, 'server/http/content-disposition.js': '4' * 64, 'client/index.html': '5' * 64}
MAIL_SQL = """
create table meta (key text primary key, value text);
insert into meta values ('schema', '7');
create table messages (id text primary key, subject text);
insert into messages values ('m1', '合成のお知らせ'), ('m2', '合成の返信');
create table grants (member text, scope text);
insert into grants values ('u1', 'read'), ('u2', 'read');
create table send_grants (member text);
insert into send_grants values ('u1');
create table outgoing (id text, status text);
insert into outgoing values ('o1', 'sent');
"""

# (場合, 偽の docker の仕掛け, この版の判断, 前の版の判断, ほかの条件)。判断は deployed＝切り替えた、rolled_back＝切り替えのあとで
# 自動で元の版に戻した、stopped＝アプリを止める前に止まった（本番は何も変わらない）。added は結果の mailTablesAdded。
SCENARIOS = [
    ('表も config も変わらない', {}, 'deployed', 'deployed', {'added': []}),
    ('message_due が足される', {'start': [{'sql': 'create table message_due (id text)'}]}, 'deployed', 'deployed',
     {'added': ['message_due']}),
    ('reply_targets が足される', {'start': [{'sql': 'create table reply_targets (id text)'}]}, 'deployed', 'deployed',
     {'added': ['reply_targets']}),
    ('知らない名前の表が足される', {'start': [{'sql': 'create table future_feature (id text)'}]}, 'deployed', 'rolled_back',
     {'added': ['future_feature']}),
    ('件数を見る権限の表が新しく足される',
     {'start': [{'sql': "create table department_grants (department text); insert into department_grants values ('d1')"}]},
     'deployed', 'rolled_back', {'added': ['department_grants']}),
    ('既存の表が消える', {'start': [{'sql': 'drop table messages'}]}, 'rolled_back', 'rolled_back', {}),
    ('meta の schema が変わる', {'start': [{'sql': "update meta set value = '8' where key = 'schema'"}]},
     'rolled_back', 'rolled_back', {}),
    ('権限の件数が変わる', {'start': [{'sql': "insert into grants values ('u3', 'read')"}]}, 'rolled_back', 'rolled_back', {}),
    ('送信の件数だけ変わる', {'start': [{'sql': "insert into outgoing values ('o2', 'queued')"}]}, 'deployed', 'deployed',
     {'added': []}),
    ('中継が入れ替えの間に threads.json を書き直す', {'start': [{'relay': True}]}, 'deployed', 'rolled_back', {'added': []}),
    ('中継が docker のたびに threads.json を書き直す', {'every': [{'relay': True}]}, 'deployed', 'stopped', {'added': []}),
    ('中継の一時ファイルが残っている',
     {'start': [{'write': 'config/line-threads/.threads.json.4242.tmp', 'text': '{}\n'}]}, 'deployed', 'rolled_back',
     {'added': []}),
    ('ほかの config が変わる', {'start': [{'write': 'config/mailbox.json', 'text': '{"changed": true}\n'}]},
     'rolled_back', 'rolled_back', {}),
    ('line-threads のほかのファイルが増える', {'start': [{'write': 'config/line-threads/threads.json.bak', 'text': '{}\n'}]},
     'rolled_back', 'rolled_back', {}),
    ('止めている間に state が変わる', {'create': [{'write': 'state/notes.txt', 'text': 'changed\n'}]},
     'rolled_back', 'rolled_back', {}),
    ('作り直したコンテナが別のイメージで動く', {'create': [{'image_id': 'sha256:' + 'e' * 64}]}, 'rolled_back', 'deployed',
     {'added': []}),
    ('新しい版に content-disposition.js が無い', {}, 'deployed', 'rolled_back',
     {'added': [], 'dist': {'server/index.js': '6' * 64, 'client/index.html': '7' * 64}}),
    ('イメージのラベルのコミットが違う', {}, 'stopped', 'stopped', {'revision': 'd' * 40}),
]


def make_app_folder(app):
    """compose のフォルダの偽物。.env・compose.yaml・config/・state/（受信箱の DB・アカウント・ほかのファイル）。"""
    (app / 'config' / 'line-threads').mkdir(parents=True)
    (app / '.env').write_text(f'SMM_AUTH_MODE=discord\nIYAKUSAI_APP_TAG={BEFORE.split(":", 1)[1]}\n')
    (app / 'compose.yaml').write_text('services:\n  iyakusai-app:\n    image: iyakusai-app:${IYAKUSAI_APP_TAG}\n')
    (app / 'config' / 'mailbox.json').write_text('{}\n')
    (app / 'config' / 'line-threads' / 'threads.json').write_text('{"version": 1, "threads": {}}\n')
    (app / 'state' / 'mailbox').mkdir(parents=True)
    db = sqlite3.connect(app / 'state' / 'mailbox' / 'mail.sqlite3')
    db.executescript(MAIL_SQL)
    db.commit()
    db.close()
    (app / 'state' / 'accounts').mkdir()
    accounts = {'u1': {'accountType': 'temporary_staff', 'status': 'active'}, 'u2': {'accountType': 'member', 'status': 'active'}}
    (app / 'state' / 'accounts' / 'accounts.json').write_text(json.dumps({'accounts': accounts}))
    (app / 'state' / 'notes.txt').write_text('x\n')
    return app


def env_tag(app):
    return 'iyakusai-app:' + (app / '.env').read_text().split('IYAKUSAI_APP_TAG=')[1].splitlines()[0]


class DeployImageTest(unittest.TestCase):
    """OPS_OLD_DEPLOY_IMAGE に前の版の場所を入れると、同じ場合を前の版でも流し、表の「前の版の判断」と同じかを確かめる。"""

    def deploy(self, tool, hooks, dist=None, revision=COMMIT):
        root = pathlib.Path(tempfile.mkdtemp(prefix='deploy-image-'))
        self.addCleanup(shutil.rmtree, root, True)
        app = make_app_folder(root / 'app')
        kit = root / 'kit'
        kit.mkdir()
        shutil.copy2(tool, kit / 'deploy-image.py')
        shutil.copy2(HERE / 'rollback-image.py', kit / 'rollback-image.py')
        bindir = root / 'bin'
        bindir.mkdir()
        (bindir / 'docker').write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} -B {shlex.quote(str(FAKE_DOCKER))} "$@"\n')
        (bindir / 'docker').chmod(0o755)
        state = root / 'docker.json'
        state.write_text(json.dumps({
            'images': {BEFORE: {'id': BEFORE_ID, 'revision': 'b' * 40, 'dist': DIST_BEFORE},
                       CANDIDATE: {'id': CANDIDATE_ID, 'revision': revision, 'dist': dist or DIST_CANDIDATE}},
            'running': BEFORE, 'running_id': BEFORE_ID, 'status': 'running', 'hooks': hooks, 'calls': []}))
        self.env = dict(os.environ, PATH=f'{bindir}{os.pathsep}{os.environ.get("PATH", "")}', FAKE_DOCKER_STATE=str(state))
        p = REAL_RUN([sys.executable, '-B', str(kit / 'deploy-image.py'), str(app), CANDIDATE, COMMIT], env=self.env,
                     stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=300)
        docker = json.loads(state.read_text())
        outcome = 'deployed' if p.returncode == 0 else 'rolled_back' if (kit / 'rollback.json').exists() else 'stopped'
        return outcome, kit, app, docker, p

    def check(self, tool, hooks, want, opts, current=True):
        outcome, kit, app, docker, p = self.deploy(tool, hooks, opts.get('dist'), opts.get('revision', COMMIT))
        self.assertEqual(outcome, want, p.stderr[-2000:])
        compose = [c[1] for c in docker['calls'] if c[0] == 'compose']
        if want == 'deployed':
            self.assertEqual((docker['running'], docker['status']), (CANDIDATE, 'running'))
            self.assertEqual(env_tag(app), CANDIDATE)
            result = json.loads((kit / 'deployment-result.json').read_text())
            self.assertTrue(result['deployed'])
            self.assertEqual(result['mailTablesAdded'], opts['added'])
            self.assertEqual(result['imageId'], docker['running_id'])
            if current:  # この版は、ラベルを確かめた候補のイメージで動いているときだけ通す（前の版は別のイメージでも通していた）
                self.assertEqual(docker['running_id'], CANDIDATE_ID)
            self.assertEqual(compose, ['stop', 'create', 'start'])
        elif want == 'rolled_back':
            self.assertEqual((docker['running'], docker['running_id'], docker['status']), (BEFORE, BEFORE_ID, 'running'))
            self.assertEqual(env_tag(app), BEFORE)
            self.assertFalse((kit / 'deployment-result.json').exists())
            self.assertEqual(compose[-1], 'up')
        else:
            self.assertEqual(compose, [])  # アプリを止めていない
            self.assertEqual((docker['running'], docker['status']), (BEFORE, 'running'))
            self.assertEqual(env_tag(app), BEFORE)

    def test_scenarios(self):
        for name, hooks, new, old, opts in SCENARIOS:
            with self.subTest(name):
                self.check(HERE / 'deploy-image.py', hooks, new, opts)
            if OLD_DEPLOY_IMAGE:
                with self.subTest(name + '（前の版）'):
                    self.check(pathlib.Path(OLD_DEPLOY_IMAGE), hooks, old, opts, current=False)

    def test_plan_leaves_out_only_the_relay_file(self):
        outcome, kit, app, docker, p = self.deploy(HERE / 'deploy-image.py', {})
        self.assertEqual(outcome, 'deployed', p.stderr[-2000:])
        before = json.loads((kit / 'plan.json').read_text())['configBefore']
        self.assertEqual(sorted(before), ['mailbox.json'])

    def test_rollback_image_returns_to_the_previous_version(self):
        # rollback-image.py は変えていない。新しい deploy-image.py の plan.json でも、元の版へ戻せる
        outcome, kit, app, docker, p = self.deploy(HERE / 'deploy-image.py', {'start': [{'sql': 'create table future_feature (id text)'}]})
        self.assertEqual(outcome, 'deployed', p.stderr[-2000:])
        r = REAL_RUN([sys.executable, '-B', str(kit / 'rollback-image.py')], env=self.env, stdin=subprocess.DEVNULL,
                     capture_output=True, text=True, timeout=300)
        self.assertEqual(r.returncode, 0, r.stderr[-2000:])
        docker = json.loads(pathlib.Path(self.env['FAKE_DOCKER_STATE']).read_text())
        self.assertEqual((docker['running'], docker['running_id']), (BEFORE, BEFORE_ID))
        self.assertEqual(env_tag(app), BEFORE)
        self.assertEqual(json.loads((kit / 'rollback.json').read_text())['image'], BEFORE)


class ToolsTextTest(unittest.TestCase):
    def test_pinned_hashes_match_the_tools(self):
        # app-release.py は写す道具の SHA-256 を固定して照らす（自分で自分を書き換えない歯止め）。道具を直したら同じ PR で TOOLS も直す
        for name, want in ar.TOOLS.items():
            got = hashlib.sha256((HERE / name).read_bytes()).hexdigest()
            self.assertEqual(got, want, f'{name} を変えたら app-release.py の TOOLS を {got} にする')

    def test_no_home_written_in_tools(self):
        # 道具に家のパス（利用者名）を直書きしない。置き場所は iyakusai_paths.py が家の形から決める
        for name in ('iyakusai_paths.py', 'app-release.py', 'deploy-image.py', 'rollback-image.py'):
            self.assertNotRegex((HERE / name).read_text(encoding='utf-8'), r'/home/[A-Za-z0-9_.-]', name)


if __name__ == '__main__':
    unittest.main()
