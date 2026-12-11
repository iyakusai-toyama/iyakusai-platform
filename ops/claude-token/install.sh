#!/bin/sh
# Bot の AI の長期トークンを画面で入れ替える道具（claude_token.py）と、systemd の user ユニットを置く・外す
# （2026-12-11・claude-token v1）。本番に置くのは委員長の承認のあと。--dry-run は確かめと「何をするか」だけを出し、何も変えない。
#
#   sudo sh install.sh tool --tool-dir DIR [--dry-run]
#       root で：claude_token.py を道具の置き場 DIR（ops/vps の道具と同じフォルダ）へ置く（前の版は .bak-<日付> に控える）
#   sh install.sh units --tool-dir DIR [--dry-run]
#       本番の利用者で：ユニットの雛形の @TOOL_DIR@ を DIR で埋めて ~/.config/systemd/user/ に置き、鍵を作って申告を置き
#       （claude_token.py keygen。鍵があれば使う）、依頼の見張り（path）と毎時の timer を有効にする。ここで画面に機能が出る
#   sh install.sh uninstall --tool-dir DIR [--dry-run]
#       本番の利用者で：path と timer を止め、申告を消して待っている依頼を取り下げ（claude_token.py retire。画面から機能が消える）、
#       ユニットを外す（鍵・記録・state/claude-token の status.json・道具の置き場の claude_token.py は残す）
#
# 道具の置き場の場所はリポジトリに書かない（ホストの名前を公開しない）。置くときに --tool-dir で渡す。
# 確かめが 1 つでも外れたら、何も変えずに終了コード 2 で止まる（--dry-run では全部の確かめを出してから止まる）。
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
UNITS="iyakusai-claude-token.path iyakusai-claude-token.service iyakusai-claude-token.timer"
ENABLE="iyakusai-claude-token.path iyakusai-claude-token.timer"
STAMP=$(date +%Y%m%d)

usage() { echo "使い方: sh install.sh tool|units|uninstall --tool-dir <道具の置き場> [--dry-run]" >&2; exit 2; }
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
[ -n "$TOOL_DIR" ] || usage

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
  if same_file "$HERE/claude_token.py" "$TOOL_DIR/claude_token.py"; then
    echo "同じ版の claude_token.py が置いてあります。何もしません。"
    return 0
  fi
  if [ -f "$TOOL_DIR/claude_token.py" ]; then
    act cp -p "$TOOL_DIR/claude_token.py" "$TOOL_DIR/claude_token.py.bak-$STAMP"
  fi
  # 持ち主・グループ・モードは app-release.py に合わせる（置き場の決まりを変えない）
  owner=$(stat -c %u "$TOOL_DIR/app-release.py")
  group=$(stat -c %g "$TOOL_DIR/app-release.py")
  mode=$(stat -c %a "$TOOL_DIR/app-release.py")
  act install -o "$owner" -g "$group" -m "$mode" "$HERE/claude_token.py" "$TOOL_DIR/claude_token.py"
  if [ "$dry" = 0 ]; then
    echo "置いた claude_token.py の SHA-256: $(sha256sum "$TOOL_DIR/claude_token.py" | cut -d' ' -f1)"
  fi
}

# 本番の利用者で流しているか・道具が置いてあるか・配置が決まるか（units と uninstall で共通）
check_user_side() {
  if [ "$(id -u)" != 0 ]; then ok "本番の利用者で流している"; else ng "root ではなく本番の利用者で流す"; fi
  check_tool_dir
  if [ -f "$TOOL_DIR/claude_token.py" ]; then ok "$TOOL_DIR/claude_token.py がある"; else ng "$TOOL_DIR/claude_token.py が無い（先に root で sh install.sh tool --tool-dir …）"; fi
  if python3 "$TOOL_DIR/iyakusai_paths.py" >/dev/null 2>&1; then
    ok "配置が決まる（iyakusai_paths.py）"
  else
    ng "iyakusai_paths.py が配置を決められない（本番の利用者で流しているか）"
  fi
}

do_units() {
  check_user_side
  if same_file "$HERE/claude_token.py" "$TOOL_DIR/claude_token.py"; then
    ok "$TOOL_DIR/claude_token.py がこのフォルダの版と同じ"
  else
    ng "$TOOL_DIR/claude_token.py がこのフォルダの版と違う（先に root で sh install.sh tool --tool-dir …）"
  fi
  for c in openssl docker systemctl; do
    if command -v "$c" >/dev/null 2>&1; then ok "$c がある"; else ng "$c が無い"; fi
  done
  if [ "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || true)" = yes ]; then
    ok "lingering が有効（ログアウトしても user のユニットが動く）"
  else
    ng "lingering が有効でない（root で loginctl enable-linger）"
  fi
  if [ -d "$HOME/.iyakusai/claude-bot" ]; then ok "Bot の設定のフォルダ（~/.iyakusai/claude-bot）がある"; else ng "Bot の設定のフォルダ（~/.iyakusai/claude-bot）が無い"; fi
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
  # 鍵を作り（あれば使う）、申告（~/app/state/claude-token/host.json）を置く。ここで画面に機能が出る
  act python3 -B "$TOOL_DIR/claude_token.py" keygen
  act systemctl --user daemon-reload
  act systemctl --user enable --now $ENABLE
  if [ "$dry" = 0 ]; then
    python3 -B "$TOOL_DIR/claude_token.py" check || true
    echo "止めるとき：sh install.sh uninstall --tool-dir $TOOL_DIR（画面から機能が消える）"
  fi
}

do_uninstall() {
  check_user_side
  state=$(systemctl --user is-active iyakusai-claude-token.service 2>/dev/null || true)
  case "$state" in
    active|activating|reloading|deactivating) ng "入れ替えの回が動いている（$state）。終わってから外す" ;;
    *) ok "入れ替えの回は動いていない（${state:-不明}）" ;;
  esac
  gate
  act systemctl --user disable --now $ENABLE
  # 申告を消し、待っている依頼を取り下げる（残すと、画面が受け付け続けて依頼が溜まる）
  act python3 -B "$TOOL_DIR/claude_token.py" retire
  for u in $UNITS; do
    if [ -f "$UNIT_DIR/$u" ]; then act rm -f "$UNIT_DIR/$u"; fi
  done
  act systemctl --user daemon-reload
  echo "残すもの：鍵 ~/secrets/host/claude-token-intake.pem・記録 ~/.iyakusai/claude-token/（1 世代の控え previous.json を含む）・"
  echo "  ~/app/state/claude-token/status.json・道具の置き場の claude_token.py（道具も外すなら root で消す）"
}

case "$cmd" in
  tool) do_tool ;;
  units) do_units ;;
  uninstall) do_uninstall ;;
esac
