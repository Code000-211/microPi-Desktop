#!/bin/sh
set -eu

fail() {
  printf 'install.sh: %s\n' "$1" >&2
  exit 1
}

REPO="${MICROPI_DESKTOP_REPO:-Code000-211/microPi-Desktop}"
VERSION="${MICROPI_DESKTOP_VERSION:-latest}"

OS=$(uname -s)
if [ "$OS" != "Linux" ]; then
  fail "this installer supports Linux only (detected: $OS)"
fi

RAW_ARCH=$(uname -m)
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) fail "unsupported architecture: $RAW_ARCH" ;;
esac

if [ -n "${MICROPI_DESKTOP_BASE_URL:-}" ]; then
  BASE="${MICROPI_DESKTOP_BASE_URL%/}"
else
  case "$VERSION" in
    latest)
      BASE="https://github.com/$REPO/releases/latest/download"
      ;;
    v[0-9]*)
      BASE="https://github.com/$REPO/releases/download/$VERSION"
      ;;
    *)
      fail "MICROPI_DESKTOP_VERSION must be 'latest' or a tag starting with 'v' (e.g. v0.1.0)"
      ;;
  esac
fi

if [ -n "${MICROPI_DESKTOP_PREFIX:-}" ] || [ -n "${PREFIX:-}" ]; then
  EFFECTIVE_PREFIX="${MICROPI_DESKTOP_PREFIX:-$PREFIX}"
  DEFAULT_BIN_DIR="$EFFECTIVE_PREFIX/bin"
  DEFAULT_SHARE_DIR="$EFFECTIVE_PREFIX/share"
else
  DEFAULT_BIN_DIR="$HOME/.local/bin"
  DEFAULT_SHARE_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
fi

TARGET_BIN_DIR="${MICROPI_DESKTOP_BIN_DIR:-${BIN_DIR:-$DEFAULT_BIN_DIR}}"
TARGET_SHARE_DIR="${MICROPI_DESKTOP_SHARE_DIR:-$DEFAULT_SHARE_DIR}"

if command -v curl >/dev/null 2>&1; then
  download() {
    curl -fsSL --retry 3 -o "$2" "$1"
  }
elif command -v wget >/dev/null 2>&1; then
  download() {
    wget -q -O "$2" "$1"
  }
else
  fail "neither curl nor wget was found in PATH"
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256_file() {
    sha256sum "$1" | awk '{ print $1 }'
  }
elif command -v shasum >/dev/null 2>&1; then
  sha256_file() {
    shasum -a 256 "$1" | awk '{ print $1 }'
  }
else
  fail "neither sha256sum nor shasum was found in PATH"
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

BIN_NAME="upi-daemon-linux-$ARCH"
DESKTOP_NAME="micropi-desktop.desktop"
ICON_NAME="icon.png"

download "$BASE/SHA256SUMS" "$TMP/SHA256SUMS"
download "$BASE/$BIN_NAME" "$TMP/upi-daemon"
download "$BASE/$DESKTOP_NAME" "$TMP/$DESKTOP_NAME"
download "$BASE/$ICON_NAME" "$TMP/$ICON_NAME"

verify_sha256() {
  want=$(awk -v n="$2" '$2 == n || $2 == "*" n { print $1; exit }' "$TMP/SHA256SUMS")
  [ -n "$want" ] || fail "SHA256SUMS has no entry for $2"
  got=$(sha256_file "$1")
  [ "$got" = "$want" ] || fail "checksum mismatch for $2 (expected $want, got $got): nothing was installed"
}

verify_sha256 "$TMP/upi-daemon" "$BIN_NAME"
verify_sha256 "$TMP/$DESKTOP_NAME" "$DESKTOP_NAME"
verify_sha256 "$TMP/$ICON_NAME" "$ICON_NAME"

mkdir -p "$TARGET_BIN_DIR" "$TARGET_SHARE_DIR/applications" "$TARGET_SHARE_DIR/icons/hicolor/256x256/apps"

cp "$TMP/upi-daemon" "$TARGET_BIN_DIR/upi-daemon.new"
chmod 755 "$TARGET_BIN_DIR/upi-daemon.new"
mv -f "$TARGET_BIN_DIR/upi-daemon.new" "$TARGET_BIN_DIR/upi-daemon"

ln -sf upi-daemon "$TARGET_BIN_DIR/upi-desktop"

EXEC_BIN="$TARGET_BIN_DIR/upi-desktop" awk '
  BEGIN {
    raw = ENVIRON["EXEC_BIN"]
    reserved = " \t\n\r\"\047\\><~|&;$*?#()`"
    needs_quote = 0
    for (i = 1; i <= length(raw); i++) {
      c = substr(raw, i, 1)
      if (index(reserved, c) > 0) {
        needs_quote = 1
        break
      }
    }
    out = ""
    for (i = 1; i <= length(raw); i++) {
      c = substr(raw, i, 1)
      if (c == "%") {
        out = out "%%"
      } else if (c == "\n") {
        out = out "\\n"
      } else if (c == "\t") {
        out = out "\\t"
      } else if (c == "\r") {
        out = out "\\r"
      } else if (needs_quote && c == "\\") {
        out = out "\\\\\\\\"
      } else if (needs_quote && (c == "\"" || c == "`" || c == "$")) {
        out = out "\\\\" c
      } else {
        out = out c
      }
    }
    if (needs_quote) {
      exec_val = "\"" out "\""
    } else {
      exec_val = out
    }
  }
  /^Exec=/ { print "Exec=" exec_val; next }
  { print }
' "$TMP/$DESKTOP_NAME" > "$TMP/$DESKTOP_NAME.rendered"

cp "$TMP/$DESKTOP_NAME.rendered" "$TARGET_SHARE_DIR/applications/$DESKTOP_NAME.new"
chmod 644 "$TARGET_SHARE_DIR/applications/$DESKTOP_NAME.new"
mv -f "$TARGET_SHARE_DIR/applications/$DESKTOP_NAME.new" "$TARGET_SHARE_DIR/applications/$DESKTOP_NAME"

cp "$TMP/$ICON_NAME" "$TARGET_SHARE_DIR/icons/hicolor/256x256/apps/micropi-desktop.png.new"
chmod 644 "$TARGET_SHARE_DIR/icons/hicolor/256x256/apps/micropi-desktop.png.new"
mv -f "$TARGET_SHARE_DIR/icons/hicolor/256x256/apps/micropi-desktop.png.new" \
  "$TARGET_SHARE_DIR/icons/hicolor/256x256/apps/micropi-desktop.png"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$TARGET_SHARE_DIR/applications" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$TARGET_SHARE_DIR/icons/hicolor" >/dev/null 2>&1 || true
fi

printf 'Installed microPi-Desktop (%s):\n' "$BIN_NAME"
printf '  binary:  %s/upi-daemon\n' "$TARGET_BIN_DIR"
printf '  command: %s/upi-desktop\n' "$TARGET_BIN_DIR"
printf '  desktop: %s/applications/%s\n' "$TARGET_SHARE_DIR" "$DESKTOP_NAME"
printf '  icon:    %s/icons/hicolor/256x256/apps/micropi-desktop.png\n' "$TARGET_SHARE_DIR"

case ":${PATH:-}:" in
  *":$TARGET_BIN_DIR:"*) ;;
  *)
    printf '\nNote: %s is not in PATH. Add it to your shell profile to run upi-desktop directly.\n' "$TARGET_BIN_DIR"
    ;;
esac
