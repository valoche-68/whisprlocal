#!/bin/bash
# Post-remove script for WhisprLocal (deb)
# Removes only Debian package-owned system integration (/usr/bin/whisprlocal
# link and AppArmor profile). Always preserves the shared OpenWhispr/WhisprLocal
# model cache (~/.cache/openwhispr) and user profile (~/.config/whisprlocal).
# Best-effort: must never fail package removal, and must never run on upgrade.

set -uo pipefail

# dpkg also invokes the old version's postrm during upgrades (arg: upgrade /
# failed-upgrade). Only clean up when the package is really going away.
case "${1:-remove}" in
  remove|purge|disappear) ;;
  *) exit 0 ;;
esac

EXECUTABLE="whisprlocal"
TARGET_BIN="/opt/WhisprLocal/$EXECUTABLE"
LINK_PATH="/usr/bin/$EXECUTABLE"

# 1. Remove /usr/bin/whisprlocal managed by this Debian package
if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove "$EXECUTABLE" "$TARGET_BIN" 2>/dev/null || true
fi
if [ -L "$LINK_PATH" ] && [ "$(readlink "$LINK_PATH" 2>/dev/null || echo "")" = "$TARGET_BIN" ]; then
  rm -f "$LINK_PATH" 2>/dev/null || true
fi

# 2. Unload and remove the package-owned AppArmor profile (leave local overrides intact)
APPARMOR_PROFILE_DEST="/etc/apparmor.d/$EXECUTABLE"
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  if command -v apparmor_status >/dev/null 2>&1 && apparmor_status --enabled >/dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && command -v apparmor_parser >/dev/null 2>&1; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" 2>/dev/null || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST" 2>/dev/null || true
fi

# 3. Refresh desktop and MIME caches
if command -v update-mime-database >/dev/null 2>&1; then
  update-mime-database /usr/share/mime 2>/dev/null || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications 2>/dev/null || true
fi

exit 0
