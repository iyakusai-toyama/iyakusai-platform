#!/usr/bin/env python3
"""ログ › システムの更新の記録（update-log.json）を本番に置く・足す、ホスト側の道具（2026-12-12）。

形は app/docs/update-log.md（アプリの app/src/server/ops/update-log.ts と同じ決まり）。アプリは読むだけで、
変わったら読み直す（再起動は要らない）。標準ライブラリだけで動く。本番の利用者（アプリの compose のフォルダの持ち主）で流す。

  python3 update_log.py check FILE        形を確かめるだけ（何も書かない）
  python3 update_log.py install FILE      確かめてから、記録をまるごと置き換える（前のものは控えに写す）
  python3 update_log.py add FILE          1 件（JSON のオブジェクト）か複数（配列）を足す。同じ id は置き換える
  python3 update_log.py show              置いてある記録の件数・最初と最後

置き場所は iyakusai_paths.py が決める（アプリの state/mailbox/update-log.json）。試験では --mailbox と --lock で変える。
書くのは反映の錠（compose のフォルダの .iyakusai-app-deploy.lock）を握っている間だけ（入れ替えの最中の state/ を変えない。
docs/contracts/app-update.md の反映の錠）。書き方は同じフォルダの一時ファイル → fsync → rename（0600）。
控えは ~/.iyakusai/backups/update-log-<時刻>.json。
"""
import argparse, contextlib, datetime, json, os, pathlib, re, sys, time

HERE = pathlib.Path(__file__).resolve().parent
FILE_NAME = 'update-log.json'
DEPLOY_LOCK = '.iyakusai-app-deploy.lock'
LOCK_WAIT = 15 * 60

LIMITS = {'bytes': 4 * 1024 * 1024, 'entries': 5000, 'title': 160, 'detail': 2000, 'version': 80, 'by': 80, 'prs': 300, 'pr_title': 300}
TARGETS = ('app', 'bot', 'site', 'server')
RESULTS = ('done', 'failed', 'rollback')
PRECISIONS = ('minute', 'approx', 'day')
HOWS = ('button', 'manual')
ID = re.compile(r'^[a-z0-9][a-z0-9._-]{0,79}$')
REQUEST_ID = re.compile(r'^[0-9a-f]{32}$')
CONTROLS = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
ISO = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$')
ENTRY_KEYS = {'id', 'at', 'precision', 'target', 'title', 'detail', 'from', 'to', 'prs', 'result', 'how', 'by', 'requestId'}


class Invalid(Exception):
    pass


def _text(value, where, limit, single_line):
    if not isinstance(value, str) or len(value) > limit:
        raise Invalid(f'{where} は {limit} 字までの文字列')
    if CONTROLS.search(value):
        raise Invalid(f'{where} に制御文字が入っています')
    if single_line and ('\n' in value or '\r' in value):
        raise Invalid(f'{where} に改行が入っています')


def _iso(value, where):
    if not isinstance(value, str) or not ISO.match(value):
        raise Invalid(f'{where} は時差つきの日時（例 2026-12-12T09:30:00+09:00）')
    try:
        datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        raise Invalid(f'{where} は日時として読めません') from None


def check_entry(e, where='entry'):
    if not isinstance(e, dict):
        raise Invalid(f'{where} はオブジェクト')
    extra = set(e) - ENTRY_KEYS
    if extra:
        raise Invalid(f'{where} に知らないキー {sorted(extra)}')
    for key in ('id', 'at', 'target', 'title'):
        if key not in e:
            raise Invalid(f'{where}.{key} がありません')
    if not isinstance(e['id'], str) or not ID.match(e['id']):
        raise Invalid(f'{where}.id は英小文字・数字・「.」「_」「-」の 80 字まで（先頭は英数字）')
    _iso(e['at'], f'{where}.at')
    if e['target'] not in TARGETS:
        raise Invalid(f'{where}.target は {TARGETS} のどれか')
    _text(e['title'], f'{where}.title', LIMITS['title'], True)
    if not e['title'].strip():
        raise Invalid(f'{where}.title が空です')
    if 'detail' in e:
        _text(e['detail'], f'{where}.detail', LIMITS['detail'], False)
    for key in ('from', 'to'):
        if key in e:
            _text(e[key], f'{where}.{key}', LIMITS['version'], True)
    if 'by' in e:
        _text(e['by'], f'{where}.by', LIMITS['by'], True)
    for key, allowed in (('precision', PRECISIONS), ('result', RESULTS), ('how', HOWS)):
        if key in e and e[key] not in allowed:
            raise Invalid(f'{where}.{key} は {allowed} のどれか')
    if 'requestId' in e and (not isinstance(e['requestId'], str) or not REQUEST_ID.match(e['requestId'])):
        raise Invalid(f'{where}.requestId は 16 進 32 桁')
    if 'prs' in e:
        if not isinstance(e['prs'], list) or len(e['prs']) > LIMITS['prs']:
            raise Invalid(f'{where}.prs は {LIMITS["prs"]} 件までの配列')
        for i, p in enumerate(e['prs']):
            w = f'{where}.prs[{i}]'
            if not isinstance(p, dict) or set(p) != {'number', 'title'}:
                raise Invalid(f'{w} は number と title だけのオブジェクト')
            if not isinstance(p['number'], int) or isinstance(p['number'], bool) or not 1 <= p['number'] <= 1_000_000:
                raise Invalid(f'{w}.number は 1 以上の整数')
            _text(p['title'], f'{w}.title', LIMITS['pr_title'], True)


def check_file(data):
    """update-log.json の中身（読んだ JSON）を確かめる。だめなら Invalid（最初の問題）。"""
    if not isinstance(data, dict) or set(data) - {'version', 'updatedAt', 'entries'}:
        raise Invalid('version・updatedAt・entries だけのオブジェクト')
    if data.get('version') != 1:
        raise Invalid('version は 1')
    if 'updatedAt' in data:
        _iso(data['updatedAt'], 'updatedAt')
    entries = data.get('entries')
    if not isinstance(entries, list) or len(entries) > LIMITS['entries']:
        raise Invalid(f'entries は {LIMITS["entries"]} 件までの配列')
    seen = set()
    for i, e in enumerate(entries):
        check_entry(e, f'entries[{i}]')
        if e['id'] in seen:
            raise Invalid(f'同じ id が 2 回あります（{e["id"]}）')
        seen.add(e['id'])


def read_json(path):
    raw = pathlib.Path(path).read_bytes()
    if len(raw) > LIMITS['bytes']:
        raise Invalid(f'大きすぎます（{LIMITS["bytes"] // 1024 // 1024}MB まで）')
    try:
        return json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise Invalid(f'JSON として読めません（{err}）') from None


def summary(data):
    entries = data['entries']
    if not entries:
        return '0 件'
    ats = sorted(e['at'] for e in entries)
    counts = {t: sum(1 for e in entries if e['target'] == t) for t in TARGETS}
    return f'{len(entries)} 件（' + '・'.join(f'{t} {n}' for t, n in counts.items()) + f'）・最初 {ats[0]}・最後 {ats[-1]}'


def now_iso():
    return datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).isoformat(timespec='seconds')


@contextlib.contextmanager
def deploy_lock(path, wait):
    import fcntl  # 本番（Linux）だけで使う
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        deadline = time.monotonic() + wait
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise SystemExit('反映の錠を取れませんでした（アプリの入れ替えの最中）。あとで流し直してください。') from None
                time.sleep(2)
        yield
    finally:
        os.close(fd)


def write_atomic(target, text):
    target = pathlib.Path(target)
    if target.is_symlink():
        raise SystemExit(f'{target} がリンクになっています。中身を確かめてください（書きません）。')
    tmp = target.parent / f'.{target.name}.{os.getpid()}.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise
    dfd = os.open(target.parent, os.O_RDONLY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def places(args):
    """書く場所：(update-log.json, 反映の錠, 控えのフォルダ)。"""
    if args.mailbox:
        mailbox = pathlib.Path(args.mailbox)
        lock = pathlib.Path(args.lock) if args.lock else mailbox / DEPLOY_LOCK
        backups = pathlib.Path(args.backups) if args.backups else mailbox / 'update-log-backups'
        return mailbox / FILE_NAME, lock, backups
    for folder in (HERE, HERE.parent / 'vps'):
        if (folder / 'iyakusai_paths.py').is_file():
            sys.path.insert(0, str(folder))
            break
    import iyakusai_paths  # noqa: E402
    paths = iyakusai_paths.resolve()
    app = pathlib.Path(paths['IY_APP'])
    return app / 'state' / 'mailbox' / FILE_NAME, app / DEPLOY_LOCK, pathlib.Path(paths['IY_BACKUPS'])


def dump(data):
    return json.dumps(data, ensure_ascii=False, indent=1) + '\n'


def save(target, lock, backups, data):
    check_file(data)
    with deploy_lock(lock, LOCK_WAIT):
        if not target.parent.is_dir():
            raise SystemExit(f'{target.parent} がありません（アプリの受信箱のフォルダ）。')
        if target.exists():
            backups.mkdir(parents=True, exist_ok=True, mode=0o700)
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            kept = backups / f'update-log-{stamp}.json'
            kept.write_bytes(target.read_bytes())
            os.chmod(kept, 0o600)
            print(f'前の記録を控えに写しました：{kept}')
        write_atomic(target, dump(data))


def main(argv=None):
    ap = argparse.ArgumentParser(description='ログ › システムの更新の記録を置く・足す')
    ap.add_argument('command', choices=('check', 'install', 'add', 'show'))
    ap.add_argument('file', nargs='?')
    ap.add_argument('--mailbox', help='試験用：update-log.json を置くフォルダ')
    ap.add_argument('--lock', help='試験用：反映の錠のファイル')
    ap.add_argument('--backups', help='試験用：控えのフォルダ')
    args = ap.parse_args(argv)
    try:
        if args.command == 'check':
            if not args.file:
                ap.error('FILE が要ります')
            data = read_json(args.file)
            check_file(data)
            print(f'形は正しいです：{summary(data)}')
            return 0
        target, lock, backups = places(args)
        if target.is_symlink():
            raise SystemExit(f'{target} がリンクになっています。中身を確かめてください（読み書きしません）。')
        if args.command == 'show':
            if not target.exists():
                print('まだ置かれていません。')
                return 0
            data = read_json(target)
            check_file(data)
            print(summary(data))
            return 0
        if not args.file:
            ap.error('FILE が要ります')
        incoming = read_json(args.file)
        if args.command == 'install':
            check_file(incoming)
            incoming['updatedAt'] = now_iso()
            save(target, lock, backups, incoming)
            print(f'置きました：{summary(incoming)}')
            return 0
        # add：1 件か配列。同じ id は置き換え、ほかは足す
        items = incoming if isinstance(incoming, list) else [incoming]
        for i, e in enumerate(items):
            check_entry(e, f'[{i}]')
        current = read_json(target) if target.exists() else {'version': 1, 'entries': []}
        check_file(current)
        by_id = {e['id']: e for e in current['entries']}
        replaced = sum(1 for e in items if e['id'] in by_id)
        for e in items:
            by_id[e['id']] = e
        current['entries'] = sorted(by_id.values(), key=lambda e: (e['at'], e['id']))
        current['updatedAt'] = now_iso()
        save(target, lock, backups, current)
        print(f'足しました：{len(items) - replaced} 件を追加・{replaced} 件を置き換え。今は {summary(current)}')
        return 0
    except Invalid as err:
        print(f'形が正しくありません：{err}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
