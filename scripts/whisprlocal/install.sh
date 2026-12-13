#!/bin/bash
set -euo pipefail

escape_desktop_exec_arg() {
  local value="$1"
  local out=""
  local i ch
  # Desktop Entry Exec= undergoes two unescaping passes:
  # 1) key-file string unescaping (\\ -> \)
  # 2) Exec double-quoted argument unescaping (\\, \", \$, \`) plus %% -> %
  for ((i = 0; i < ${#value}; i++)); do
    ch="${value:i:1}"
    case "$ch" in
      \\) out+='\\\\' ;;
      \") out+='\\"' ;;
      \$) out+='\\$' ;;
      \`) out+='\\`' ;;
      %)  out+='%%' ;;
      *)  out+="$ch" ;;
    esac
  done
  printf '"%s"' "$out"
}

SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ ! -x "$SOURCE_DIR/whisprlocal-app" || ! -x "$SOURCE_DIR/whisprlocal" ]]; then
  echo 'Run resources/install.sh from an extracted WhisprLocal archive.' >&2
  exit 1
fi

VERSION=$(ELECTRON_RUN_AS_NODE=1 "$SOURCE_DIR/whisprlocal-app" -e 'process.stdout.write(require(process.argv[1]).version)' "$SOURCE_DIR/resources/app.asar/package.json")
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Invalid WhisprLocal version: $VERSION" >&2
  exit 1
fi

INSTALL_ROOT_RAW="${WHISPRLOCAL_INSTALL_DIR:-$HOME/.local/opt/WhisprLocal}"
if [[ -z "$INSTALL_ROOT_RAW" || "$INSTALL_ROOT_RAW" == *$'\n'* || "$INSTALL_ROOT_RAW" == *$'\r'* ]]; then
  echo 'Invalid WHISPRLOCAL_INSTALL_DIR.' >&2
  exit 1
fi

mkdir -p -- "$INSTALL_ROOT_RAW"
INSTALL_ROOT="$(cd -- "$INSTALL_ROOT_RAW" && pwd -P)"
if [[ "$INSTALL_ROOT" == "/" || "$INSTALL_ROOT" == "$SOURCE_DIR" || "$INSTALL_ROOT" == "$SOURCE_DIR"/* ]]; then
  echo "Install directory cannot be / or inside the extracted archive: $INSTALL_ROOT" >&2
  exit 1
fi

if [[ -n "${XDG_DATA_HOME:-}" && "$XDG_DATA_HOME" == /* ]]; then
  DATA_HOME="$XDG_DATA_HOME"
else
  DATA_HOME="$HOME/.local/share"
fi
BIN_DIR="$HOME/.local/bin"
APPS_DIR="$DATA_HOME/applications"
ICON_DIR="$DATA_HOME/icons/hicolor/512x512/apps"

STAGING=""
ALLOCATED_TARGET=""
TMP_INSTALL_JSON=""
TMP_CURRENT=""
TMP_PREVIOUS=""
TMP_BIN_LINK=""
TMP_DESKTOP=""
TMP_ICON=""

cleanup() {
  [[ -n "$STAGING" && -e "$STAGING" ]] && rm -rf -- "$STAGING" 2>/dev/null || true
  [[ -n "$ALLOCATED_TARGET" && -d "$ALLOCATED_TARGET" ]] && rmdir -- "$ALLOCATED_TARGET" 2>/dev/null || true
  [[ -n "$TMP_INSTALL_JSON" && -e "$TMP_INSTALL_JSON" ]] && rm -f -- "$TMP_INSTALL_JSON" 2>/dev/null || true
  [[ -n "$TMP_CURRENT" && ( -e "$TMP_CURRENT" || -L "$TMP_CURRENT" ) ]] && rm -f -- "$TMP_CURRENT" 2>/dev/null || true
  [[ -n "$TMP_PREVIOUS" && ( -e "$TMP_PREVIOUS" || -L "$TMP_PREVIOUS" ) ]] && rm -f -- "$TMP_PREVIOUS" 2>/dev/null || true
  [[ -n "$TMP_BIN_LINK" && ( -e "$TMP_BIN_LINK" || -L "$TMP_BIN_LINK" ) ]] && rm -f -- "$TMP_BIN_LINK" 2>/dev/null || true
  [[ -n "$TMP_DESKTOP" && -e "$TMP_DESKTOP" ]] && rm -f -- "$TMP_DESKTOP" 2>/dev/null || true
  [[ -n "$TMP_ICON" && -e "$TMP_ICON" ]] && rm -f -- "$TMP_ICON" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p -- "$INSTALL_ROOT/versions" "$BIN_DIR" "$APPS_DIR" "$ICON_DIR"

# Stage into a private temporary directory so an interrupted copy never leaves
# a partial version directory or blocks a subsequent reinstall.
STAGING="$(mktemp -d "$INSTALL_ROOT/versions/.staging-${VERSION}-XXXXXX")"
cp -a -- "$SOURCE_DIR/." "$STAGING/"
if [[ ! -x "$STAGING/whisprlocal" || ! -x "$STAGING/whisprlocal-app" ]]; then
  echo 'Staged installation is missing required executables.' >&2
  exit 1
fi

# Never overwrite an existing version directory (it may be active or the rollback target).
TARGET="$INSTALL_ROOT/versions/$VERSION"
if [[ -e "$TARGET" || -L "$TARGET" ]]; then
  TARGET="$(mktemp -d "$INSTALL_ROOT/versions/${VERSION}-XXXXXX")"
  ALLOCATED_TARGET="$TARGET"
fi
mv -T -- "$STAGING" "$TARGET"
STAGING=""
ALLOCATED_TARGET=""

# Capture current active version before switching, without mutating `previous` yet.
PREVIOUS_TARGET=""
if [[ -L "$INSTALL_ROOT/current" ]]; then
  PREVIOUS_TARGET="$(readlink -f -- "$INSTALL_ROOT/current" 2>/dev/null || true)"
fi

TMP_INSTALL_JSON="$(mktemp "$INSTALL_ROOT/.install.json.XXXXXX")"
printf '{"format":"unpacked"}\n' > "$TMP_INSTALL_JSON"
chmod 0644 "$TMP_INSTALL_JSON"
mv -f -- "$TMP_INSTALL_JSON" "$INSTALL_ROOT/install.json"
TMP_INSTALL_JSON=""

TMP_CURRENT="$(mktemp -u "$INSTALL_ROOT/.current-new-XXXXXX")"
ln -sfn -- "$TARGET" "$TMP_CURRENT"
mv -Tf -- "$TMP_CURRENT" "$INSTALL_ROOT/current"
TMP_CURRENT=""

# Only update `previous` after `current` has been atomically switched.
if [[ -n "$PREVIOUS_TARGET" && -d "$PREVIOUS_TARGET" && "$PREVIOUS_TARGET" != "$TARGET" ]]; then
  TMP_PREVIOUS="$(mktemp -u "$INSTALL_ROOT/.previous-new-XXXXXX")"
  ln -sfn -- "$PREVIOUS_TARGET" "$TMP_PREVIOUS"
  mv -Tf -- "$TMP_PREVIOUS" "$INSTALL_ROOT/previous"
  TMP_PREVIOUS=""
fi

TMP_BIN_LINK="$(mktemp -u "$BIN_DIR/.whisprlocal-XXXXXX")"
ln -sfn -- "$INSTALL_ROOT/current/whisprlocal" "$TMP_BIN_LINK"
mv -Tf -- "$TMP_BIN_LINK" "$BIN_DIR/whisprlocal"
TMP_BIN_LINK=""

ESCAPED_EXEC="$(escape_desktop_exec_arg "$INSTALL_ROOT/current/whisprlocal")"
TMP_DESKTOP="$(mktemp "$APPS_DIR/.whisprlocal.desktop.XXXXXX")"
printf '%s\n' \
  '[Desktop Entry]' \
  'Name=WhisprLocal' \
  'Comment=Local and self-hosted dictation' \
  "Exec=$ESCAPED_EXEC" \
  'Icon=whisprlocal' \
  'Type=Application' \
  'Categories=AudioVideo;Audio;' \
  'Terminal=false' \
  'StartupWMClass=whisprlocal' \
  > "$TMP_DESKTOP"
chmod 0644 "$TMP_DESKTOP"
mv -f -- "$TMP_DESKTOP" "$APPS_DIR/whisprlocal.desktop"
TMP_DESKTOP=""

if [[ -f "$TARGET/resources/src/assets/icon.png" ]]; then
  TMP_ICON="$(mktemp "$ICON_DIR/.whisprlocal.png.XXXXXX")"
  cp -- "$TARGET/resources/src/assets/icon.png" "$TMP_ICON"
  chmod 0644 "$TMP_ICON"
  mv -f -- "$TMP_ICON" "$ICON_DIR/whisprlocal.png"
  TMP_ICON=""
fi

command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f -t "$DATA_HOME/icons/hicolor" >/dev/null 2>&1 || true
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
command -v kbuildsycoca6 >/dev/null 2>&1 && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
printf 'Installed WhisprLocal %s. Your profile and model cache were preserved.\n' "$VERSION"
