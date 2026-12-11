"""update_log.py の試験（2026-12-12）。合成の記録だけ。python3 -B -m unittest test_update_log -v"""
import io, json, os, pathlib, sys, tempfile, unittest
from contextlib import redirect_stderr, redirect_stdout

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import update_log  # noqa: E402

POSIX = os.name == 'posix'


def entry(i, **more):
    return {'id': f'app-{i}', 'at': f'2026-12-{i:02d}T10:00:00+09:00', 'target': 'app', 'title': f'合成の変更 {i}', **more}


class CheckTest(unittest.TestCase):
    def test_a_well_formed_record_passes(self):
        update_log.check_file({'version': 1, 'updatedAt': '2026-12-12T09:00:00+09:00', 'entries': [
            entry(1),
            entry(2, precision='approx', target='bot', result='rollback', how='button', by='合成 委員', requestId='0' * 32,
                  prs=[{'number': 12, 'title': '合成 PR'}], detail='1 行目\n2 行目', **{'from': 'abc1234', 'to': 'def5678'}),
        ]})

    def test_refuses_what_the_app_would_refuse(self):
        cases = [
            ({'version': 2, 'entries': []}, 'version'),
            ({'version': 1, 'entries': [entry(1, id='Bad Id')]}, 'id'),
            ({'version': 1, 'entries': [entry(1, at='2026-12-01 10:00')]}, 'at'),
            ({'version': 1, 'entries': [entry(1, at='2026-12-01T10:00:00')]}, 'at'),
            ({'version': 1, 'entries': [entry(1, target='mail')]}, 'target'),
            ({'version': 1, 'entries': [entry(1, title='改行\nあり')]}, '改行'),
            ({'version': 1, 'entries': [entry(1, title=' ')]}, '空'),
            ({'version': 1, 'entries': [entry(1, secret='x')]}, '知らないキー'),
            ({'version': 1, 'entries': [entry(1, prs=[{'number': 0, 'title': 'x'}])]}, 'number'),
            ({'version': 1, 'entries': [entry(1, prs=[{'number': 1, 'title': 'x', 'url': 'y'}])]}, 'prs'),
            ({'version': 1, 'entries': [entry(1, requestId='xyz')]}, 'requestId'),
            ({'version': 1, 'entries': [entry(1, detail='\x07')]}, '制御文字'),
            ({'version': 1, 'entries': [entry(1), entry(1)]}, '同じ id'),
            ({'version': 1, 'entries': [], 'extra': 1}, 'entries だけ'),
        ]
        for data, word in cases:
            with self.subTest(word=word), self.assertRaises(update_log.Invalid) as got:
                update_log.check_file(data)
            self.assertIn(word, str(got.exception))

    def test_check_command_writes_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            f = pathlib.Path(d) / 'in.json'
            f.write_text(json.dumps({'version': 1, 'entries': [entry(1)]}), encoding='utf-8')
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(update_log.main(['check', str(f)]), 0)
            self.assertIn('1 件', out.getvalue())
            self.assertEqual(sorted(p.name for p in pathlib.Path(d).iterdir()), ['in.json'])
            f.write_text('{', encoding='utf-8')
            with redirect_stderr(io.StringIO()):
                self.assertEqual(update_log.main(['check', str(f)]), 1)


@unittest.skipUnless(POSIX, '錠（fcntl）と 0600 は本番と同じ POSIX で確かめる')
class InstallAddTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.mailbox = self.root / 'mailbox'
        self.mailbox.mkdir()
        self.backups = self.root / 'backups'
        self.lock = self.root / 'deploy.lock'

    def tearDown(self):
        self.tmp.cleanup()

    def run_tool(self, *args):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(out):
            code = update_log.main([*args, '--mailbox', str(self.mailbox), '--lock', str(self.lock), '--backups', str(self.backups)])
        return code, out.getvalue()

    def put(self, name, value):
        p = self.root / name
        p.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
        return str(p)

    def installed(self):
        return json.loads((self.mailbox / 'update-log.json').read_text(encoding='utf-8'))

    def test_install_places_the_whole_record_0600_and_keeps_the_previous(self):
        code, out = self.run_tool('install', self.put('a.json', {'version': 1, 'entries': [entry(1), entry(2)]}))
        self.assertEqual(code, 0, out)
        target = self.mailbox / 'update-log.json'
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertEqual([e['id'] for e in self.installed()['entries']], ['app-1', 'app-2'])
        self.assertIn('updatedAt', self.installed())
        code, out = self.run_tool('install', self.put('b.json', {'version': 1, 'entries': [entry(3)]}))
        self.assertEqual(code, 0, out)
        self.assertEqual([e['id'] for e in self.installed()['entries']], ['app-3'])
        kept = list(self.backups.iterdir())
        self.assertEqual(len(kept), 1)
        self.assertEqual([e['id'] for e in json.loads(kept[0].read_text(encoding='utf-8'))['entries']], ['app-1', 'app-2'])
        self.assertEqual([p.name for p in self.mailbox.iterdir()], ['update-log.json'])  # no temporary file left

    def test_a_bad_file_is_not_placed(self):
        self.run_tool('install', self.put('a.json', {'version': 1, 'entries': [entry(1)]}))
        code, _ = self.run_tool('install', self.put('b.json', {'version': 1, 'entries': [entry(1, target='mail')]}))
        self.assertEqual(code, 1)
        self.assertEqual([e['id'] for e in self.installed()['entries']], ['app-1'])

    def test_add_appends_or_replaces_by_id_in_time_order(self):
        self.run_tool('install', self.put('a.json', {'version': 1, 'entries': [entry(1), entry(5)]}))
        code, out = self.run_tool('add', self.put('one.json', entry(3)))
        self.assertEqual(code, 0, out)
        code, out = self.run_tool('add', self.put('two.json', [entry(5, title='直した題'), entry(4)]))
        self.assertEqual(code, 0, out)
        self.assertIn('1 件を追加・1 件を置き換え', out)
        self.assertEqual([(e['id'], e['title']) for e in self.installed()['entries']],
                         [('app-1', '合成の変更 1'), ('app-3', '合成の変更 3'), ('app-4', '合成の変更 4'), ('app-5', '直した題')])

    def test_add_before_anything_is_placed_starts_the_record(self):
        code, out = self.run_tool('add', self.put('one.json', entry(1)))
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.installed()['entries']), 1)

    def test_a_link_in_place_of_the_record_is_not_written_through(self):
        outside = self.root / 'outside.json'
        outside.write_text('{}', encoding='utf-8')
        (self.mailbox / 'update-log.json').symlink_to(outside)
        with self.assertRaises(SystemExit):
            self.run_tool('add', self.put('one.json', entry(1)))
        self.assertEqual(outside.read_text(encoding='utf-8'), '{}')

    def test_show(self):
        code, out = self.run_tool('show')
        self.assertIn('まだ置かれていません', out)
        self.run_tool('install', self.put('a.json', {'version': 1, 'entries': [entry(1), entry(2, target='bot')]}))
        code, out = self.run_tool('show')
        self.assertIn('2 件（app 1・bot 1・site 0・server 0）', out)


if __name__ == '__main__':
    unittest.main()
