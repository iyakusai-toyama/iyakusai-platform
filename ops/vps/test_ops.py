#!/usr/bin/env python3
"""ops/vps の試験（2026-11-10）。Linux で流す（pwd を使うため）：python3 -B -m unittest test_ops -v
偽の家（配置 new・試験の中だけ足す 2 つ目の形・両方・途中まで・無し）を一時フォルダに作る。docker は偽物に差し替える。
本番には触らない。"""
import contextlib, hashlib, importlib.util, io, json, os, pathlib, sqlite3, subprocess, sys, tarfile, tempfile, unittest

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


class ToolsTextTest(unittest.TestCase):
    def test_no_home_written_in_tools(self):
        # 道具に家のパス（利用者名）を直書きしない。置き場所は iyakusai_paths.py が家の形から決める
        for name in ('iyakusai_paths.py', 'app-release.py', 'deploy-image.py', 'rollback-image.py'):
            self.assertNotRegex((HERE / name).read_text(encoding='utf-8'), r'/home/[A-Za-z0-9_.-]', name)


if __name__ == '__main__':
    unittest.main()
