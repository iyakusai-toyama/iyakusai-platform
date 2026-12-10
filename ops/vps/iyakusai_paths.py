#!/usr/bin/env python3
"""本番の置き場所を、家の中のフォルダの形から決めて同じ名前（IY_*）で引く（2026-11-10）。

反映の包み（build・deploy・Bot の差し替え・再起動のあとの確認）に家やフォルダを直書きしないために使う。
配置は家の中のフォルダの形だけで決める（利用者名は見ない）：
  配置 new：~/core/core-supervisor.conf と ~/app/compose.yaml がある
LAYOUTS の形が 2 つ以上そろう・どれもそろわない・途中まで、のときは決めずに止まる（取り違えて別の家へ書くのを防ぐ）。
引っ越しの前の配置（old）は、そのホストを片付けたので外した（2026-12-11）。名前 new は、ホストのほかの道具が
IY_LAYOUT で見ているので変えない。

  python3 iyakusai_paths.py              置き場所を JSON で出す
  python3 iyakusai_paths.py --shell      シェルの代入で出す（eval "$(python3 iyakusai_paths.py --shell)" → IY_* が決まる）
  python3 iyakusai_paths.py --home DIR   家を指定する（root で流す確認・試験用。家の持ち主を IY_USER にする）
決められないときは終了コード 2 と理由を標準エラーに出す。何も書かない。
"""
import json, os, pathlib, pwd, shlex, sys

# 家からの相対パス。配置を足すときは、ここに形を 1 つ足す（形が 2 つそろう家では止まる）。
LAYOUTS = {
    'new': {'core': 'core', 'app': 'app', 'worker': 'minutes-worker'},
}


class LayoutError(Exception):
    pass


def _complete(home, rel):
    return (home / rel['core'] / 'core-supervisor.conf').is_file() and (home / rel['app'] / 'compose.yaml').is_file()


def _partial(home, rel):
    return (home / rel['core']).exists() or (home / rel['app']).exists()


def resolve(home=None, check_user=True):
    """置き場所の辞書を返す。決められなければ LayoutError。"""
    home = pathlib.Path(home or os.environ.get('HOME') or pathlib.Path.home()).resolve()
    found = [name for name, rel in LAYOUTS.items() if _complete(home, rel)]
    if len(found) != 1:
        if found:
            raise LayoutError(f'{home} に配置の形が両方そろっている（{", ".join(found)}。どちらへ書くか決められない）')
        half = [name for name, rel in LAYOUTS.items() if _partial(home, rel)]
        detail = f'（途中まであるもの：{", ".join(half)}）' if half else ''
        raise LayoutError(f'{home} に本番の配置が見つからない{detail}。本番の利用者で流しているか確かめる')
    layout = found[0]
    rel = LAYOUTS[layout]
    owner = pwd.getpwuid(home.stat().st_uid).pw_name
    if check_user:
        me = pwd.getpwuid(os.getuid()).pw_name
        if me != owner:
            raise LayoutError(f'家 {home} の持ち主は {owner}、流しているのは {me}。本番の利用者で流す（root の確認は --home を付ける）')
    core = home / rel['core']
    app = home / rel['app']
    return {
        'IY_LAYOUT': layout,
        'IY_USER': owner,
        'IY_UID': str(home.stat().st_uid),
        'IY_HOME': str(home),
        'IY_CORE': str(core),
        'IY_SUPCONF': str(core / 'core-supervisor.conf'),
        'IY_BOTLOG': str(core / 'run' / 'bot.log'),
        'IY_APP': str(app),
        'IY_MINUTES_DB': str(app / 'state' / 'mailbox' / 'minutes.sqlite3'),
        'IY_MINUTES_AUDIO': str(app / 'state' / 'mailbox' / 'minutes-audio'),
        'IY_WORKER': str(home / rel['worker']),
        'IY_BOT_SRC': str(home / 'iyakusai' / 'bot' / 'src'),
        'IY_BOT_PY': str(home / 'iyakusai' / 'venv' / 'bin' / 'python'),
        'IY_DRIVE': str(home / 'iyakusai' / 'drive'),
        'IY_BACKUPS': str(home / '.iyakusai' / 'backups'),
    }


def main(argv):
    home = None
    if '--home' in argv:
        i = argv.index('--home')
        if i + 1 >= len(argv):
            print('--home の後に家のフォルダを書く', file=sys.stderr)
            return 2
        home = argv[i + 1]
    try:
        paths = resolve(home, check_user=home is None)
    except LayoutError as e:
        print(f'止めました: {e}', file=sys.stderr)
        return 2
    if '--shell' in argv:
        for k, v in paths.items():
            print(f'{k}={shlex.quote(v)}')
    else:
        print(json.dumps(paths, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
