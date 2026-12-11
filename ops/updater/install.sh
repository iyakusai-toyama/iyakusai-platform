#!/bin/sh
# ボタンで更新する道具（app_update.py）と、systemd の user ユニットを置く・外す（2026-12-11・app-update v1）。
# 本番に置くのは委員長の承認のあと。--dry-run は確かめと「何をするか」だけを出し、何も変えない。
#
#   sudo sh install.sh tool --tool-dir DIR [--dry-run]
#       root で：app_update.py を道具の置き場 DIR（ops/vps の道具と同じフォルダ）へ置く（前の版は .bak-<日付> に控える）
#   sh install.sh units --tool-dir DIR [--dry-run]
#       本番の利用者で：ユニットの雛形の @TOOL_DIR@ を DIR で埋めて ~/.config/systemd/user/ に置き、
#       依頼の見張り（path）・確認の依頼の見張り（path。画面の［今すぐ確かめる］）と一覧の timer を有効にする
#   sh install.sh uninstall [--dry-run]
#       本番の利用者で：path と timer を止めてユニットを外す（記録・キット・state/updates・道具の置き場の app_update.py は残す）
#
# 道具の置き場の場所はリポジトリに書かない（ホストの名前を公開しない）。置くときに --tool-dir で渡す。
# 確かめが 1 つでも外れたら、何も変えずに終了コード 2 で止まる（--dry-run では全部の確かめを出してから止まる）。
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
UNITS="iyakusai-app-update.path iyakusai-app-update.service iyakusai-app-update-refresh.path iyakusai-app-update-refresh.service iyakusai-app-update-refresh.timer"
ENABLE="iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer"
STAMP=$(date +%Y%m%d)

usage() { echo "使い方: sh install.sh tool|units --tool-dir <道具の置き場> [--dry-run] / sh install.sh uninstall [--dry-run]" >&2; exit 2; }
cmd=
dry=0
TOOL_DIR=
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --tool-dir) [ $# -ge 2 ] || usage; TOOL_DIR=$2; shift ;;
    tool|units|uninstall) [ -z "$cmd" ] || usage; cmd=$1 ;;
    *) usage ;;
  esac
  shift
done
[ -n "$cmd" ] || usage
case "$cmd" in tool|units) [ -n "$TOOL_DIR" ] || usage ;; esac

failed=0
ok() { echo "確かめ: $*"; }
ng() { echo "止まる理由: $*" >&2; failed=1; }
# 確かめが外れていれば、変える前に止まる
gate() {
  if [ "$failed" != 0 ]; then
    echo "何も変えずに止めました。" >&2
    exit 2
  fi
  if [ "$dry" = 1 ]; then echo "（--dry-run：次のことをします。まだ何も変えていません）"; fi
}
# 変えるコマンドを出し、--dry-run でなければ流す
act() {
  echo "  + $*"
  if [ "$dry" = 0 ]; then "$@"; fi
}
same_file() { [ -f "$1" ] && [ -f "$2" ] && cmp -s "$1" "$2"; }
# 道具の置き場：絶対パスで、ユニットに埋めても崩れない文字だけ
check_tool_dir() {
  case "$TOOL_DIR" in
    /*) ;;
    *) ng "--tool-dir は絶対パスで書く（$TOOL_DIR）"; return ;;
  esac
  if printf '%s' "$TOOL_DIR" | grep -q '[^A-Za-z0-9._/-]'; then
    ng "--tool-dir に使えない文字がある（英数字と . _ - / だけ）"
    return
  fi
  TOOL_DIR=${TOOL_DIR%/}
}

do_tool() {
  if [ "$(id -u)" = 0 ]; then ok "root で流している"; else ng "root で流す（sudo sh install.sh tool --tool-dir …）"; fi
  check_tool_dir
  for f in app-release.py iyakusai_paths.py; do
    if [ -f "$TOOL_DIR/$f" ]; then ok "$TOOL_DIR/$f がある"; else ng "$TOOL_DIR/$f が無い（ops/vps の道具の置き場を渡す。ops/vps/README.md）"; fi
  done
  gate
  if same_file "$HERE/app_update.py" "$TOOL_DIR/app_update.py"; then
    echo "同じ版の app_update.py が置いてあります。何もしません。"
    return 0
  fi
  if [ -f "$TOOL_DIR/app_update.py" ]; then
    act cp -p "$TOOL_DIR/app_update.py" "$TOOL_DIR/app_update.py.bak-$STAMP"
  fi
  # 持ち主・グループ・モードは app-release.py に合わせる（置き場の決まりを変えない）
  owner=$(stat -c %u "$TOOL_DIR/app-release.py")
  group=$(stat -c %g "$TOOL_DIR/app-release.py")
  mode=$(stat -c %a "$TOOL_DIR/app-release.py")
  act install -o "$owner" -g "$group" -m "$mode" "$HERE/app_update.py" "$TOOL_DIR/app_update.py"
  if [ "$dry" = 0 ]; then
    echo "置いた app_update.py の SHA-256: $(sha256sum "$TOOL_DIR/app_update.py" | cut -d' ' -f1)"
  fi
}

do_units() {
  if [ "$(id -u)" != 0 ]; then ok "本番の利用者で流している"; else ng "root ではなく本番の利用者で流す"; fi
  check_tool_dir
  if same_file "$HERE/app_update.py" "$TOOL_DIR/app_update.py"; then
    ok "$TOOL_DIR/app_update.py がこのフォルダの版と同じ"
  else
    ng "$TOOL_DIR/app_update.py が無いか、このフォルダの版と違う（先に root で sh install.sh tool --tool-dir …）"
  fi
  if [ -f "$TOOL_DIR/app-release.py" ]; then ok "$TOOL_DIR/app-release.py がある"; else ng "$TOOL_DIR/app-release.py が無い"; fi
  if python3 "$TOOL_DIR/iyakusai_paths.py" >/dev/null 2>&1; then
    ok "配置が決まる（iyakusai_paths.py）"
  else
    ng "iyakusai_paths.py が配置を決められない（本番の利用者で流しているか）"
  fi
  for c in git docker systemctl; do
    if command -v "$c" >/dev/null 2>&1; then ok "$c がある"; else ng "$c が無い"; fi
  done
  if [ "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || true)" = yes ]; then
    ok "lingering が有効（ログアウトしても user のユニットが動く）"
  else
    ng "lingering が有効でない（root で loginctl enable-linger）"
  fi
  for u in $UNITS; do
    if [ -f "$HERE/systemd/$u" ]; then :; else ng "$HERE/systemd/$u が無い"; fi
  done
  gate
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  act mkdir -p "$UNIT_DIR"
  for u in $UNITS; do
    # 雛形の @TOOL_DIR@ を埋める（check_tool_dir で、区切りの | と特別な文字が無いことを確かめてある）
    sed "s|@TOOL_DIR@|$TOOL_DIR|g" "$HERE/systemd/$u" > "$work/$u"
    if same_file "$work/$u" "$UNIT_DIR/$u"; then continue; fi
    if [ -f "$UNIT_DIR/$u" ]; then act cp -p "$UNIT_DIR/$u" "$UNIT_DIR/$u.bak-$STAMP"; fi
    act install -m 0644 "$work/$u" "$UNIT_DIR/$u"
  done
  act systemctl --user daemon-reload
  act systemctl --user enable --now $ENABLE
  # 最初の一覧を書く（GitHub から main を取る。初回は少し時間がかかる）
  act systemctl --user start iyakusai-app-update-refresh.service
  if [ "$dry" = 0 ]; then
    systemctl --user list-timers iyakusai-app-update-refresh.timer --no-pager || true
    echo "止めるとき：systemctl --user stop $ENABLE（動いている回は止めない）"
  fi
}

do_uninstall() {
  if [ "$(id -u)" != 0 ]; then ok "本番の利用者で流している"; else ng "root ではなく本番の利用者で流す"; fi
  state=$(systemctl --user is-active iyakusai-app-update.service 2>/dev/null || true)
  case "$state" in
    active|activating|reloading|deactivating) ng "更新の回が動いている（$state）。終わってから外す（入れ替えの途中で止めない）" ;;
    *) ok "更新の回は動いていない（${state:-不明}）" ;;
  esac
  gate
  act systemctl --user disable --now $ENABLE
  for u in $UNITS; do
    if [ -f "$UNIT_DIR/$u" ]; then act rm -f "$UNIT_DIR/$u"; fi
  done
  act systemctl --user daemon-reload
  echo "残すもの：記録 ~/.iyakusai/app-updates/・キット ~/app-updates/・~/app/state/updates/・道具の置き場の app_update.py"
  echo "（道具も外すなら、root で道具の置き場の app_update.py を消す。画面には最後の一覧と状態が残る）"
}

case "$cmd" in
  tool) do_tool ;;
  units) do_units ;;
  uninstall) do_uninstall ;;
esac
