#!/bin/bash
# Post-install script for WhisprLocal (deb)
# Sets up /usr/bin/whisprlocal, chrome-sandbox permissions, desktop/MIME
# caches, AppArmor profile (Ubuntu 24+), and ydotool daemon prerequisites.
# Best-effort: nothing here may fail the package install.

set -uo pipefail

case "${1:-configure}" in
  configure) ;;
  *) exit 0 ;;
esac

EXECUTABLE="whisprlocal"

# 0. Locate the installed package directory and set SUID bit on chrome-sandbox
#    (required by Electron when user namespaces are unavailable, and checked by
#    the WhisprLocal wrapper script before falling back to --no-sandbox).
CHROME_SANDBOX=$(dpkg -L whisprlocal 2>/dev/null | grep -m1 '/chrome-sandbox$' || echo "")
if [ -z "$CHROME_SANDBOX" ]; then
  # Fallback: conventional electron-builder install path
  CHROME_SANDBOX="/opt/WhisprLocal/chrome-sandbox"
fi
INSTALL_DIR="$(dirname "$CHROME_SANDBOX")"
if [ -z "$INSTALL_DIR" ] || [ "$INSTALL_DIR" = "." ] || [ "$INSTALL_DIR" = "/" ]; then
  INSTALL_DIR="/opt/WhisprLocal"
fi
if [ -f "$CHROME_SANDBOX" ]; then
  chown root:root "$CHROME_SANDBOX" 2>/dev/null || true
  chmod 4755 "$CHROME_SANDBOX" 2>/dev/null || true
fi

# 0b. Register /usr/bin/whisprlocal so CLI and MCP commands work on PATH
TARGET_BIN="$INSTALL_DIR/$EXECUTABLE"
LINK_PATH="/usr/bin/$EXECUTABLE"
if command -v update-alternatives >/dev/null 2>&1; then
  # Remove previous direct symlink if it doesn't use update-alternatives
  if [ -L "$LINK_PATH" ] && [ "$(readlink "$LINK_PATH" 2>/dev/null || echo "")" != "/etc/alternatives/$EXECUTABLE" ]; then
    rm -f "$LINK_PATH" 2>/dev/null || true
  fi
  update-alternatives --install "$LINK_PATH" "$EXECUTABLE" "$TARGET_BIN" 100 2>/dev/null \
    || ln -sf "$TARGET_BIN" "$LINK_PATH" 2>/dev/null || true
else
  ln -sf "$TARGET_BIN" "$LINK_PATH" 2>/dev/null || true
fi

# 0c. Refresh desktop and MIME caches
if command -v update-mime-database >/dev/null 2>&1; then
  update-mime-database /usr/share/mime 2>/dev/null || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications 2>/dev/null || true
fi

# 0d. Install AppArmor profile (Ubuntu 24+) when supported by the running parser
APPARMOR_PROFILE_SOURCE="$INSTALL_DIR/resources/apparmor-profile"
APPARMOR_PROFILE_TARGET="/etc/apparmor.d/$EXECUTABLE"
if [ -f "$APPARMOR_PROFILE_SOURCE" ] && [ -d /etc/apparmor.d ] && command -v apparmor_status >/dev/null 2>&1 && apparmor_status --enabled >/dev/null 2>&1; then
  if command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" >/dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET" 2>/dev/null || true
    chmod 0644 "$APPARMOR_PROFILE_TARGET" 2>/dev/null || true
    if [ -f "$APPARMOR_PROFILE_TARGET" ] && ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; }; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET" 2>/dev/null || true
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

UDEV_RULE='KERNEL=="uinput", GROUP="input", MODE="0660", TAG+="uaccess"'
UDEV_RULE_PATH="/etc/udev/rules.d/70-uinput.rules"
SERVICE_PATH="/usr/lib/systemd/user/ydotoold.service"

# Detect the real user (not root) who triggered the install.
# No SUDO_USER and no tty (GUI installers, D-Bus backed ones like Aptkit) is fine:
# the user-specific steps below are simply skipped.
REAL_USER="${SUDO_USER:-}"
if [ -z "$REAL_USER" ] || [ "$REAL_USER" = "root" ]; then
  REAL_USER=$(logname 2>/dev/null || echo "")
fi
if [ "$REAL_USER" = "root" ]; then
  REAL_USER=""
fi

# 1. udev rule for /dev/uinput — only where udev actually exists (skipped in
#    containers, chroots and minimal systems, where the rule is useless anyway)
if [ -d /etc/udev/rules.d ]; then
  if [ ! -f "$UDEV_RULE_PATH" ] || ! grep -q uinput "$UDEV_RULE_PATH" 2>/dev/null; then
    echo "$UDEV_RULE" > "$UDEV_RULE_PATH" 2>/dev/null || true
    udevadm control --reload-rules 2>/dev/null || true
    udevadm trigger /dev/uinput 2>/dev/null || true
  fi
fi

# 2. Add user to input group
if [ -n "$REAL_USER" ]; then
  if ! id -nG "$REAL_USER" 2>/dev/null | grep -qw input; then
    usermod -aG input "$REAL_USER" 2>/dev/null || true
  fi
fi

# 3. systemd user service for ydotoold
# Skip if a service already exists (e.g. Fedora ships one with the ydotool package)
# or if systemd is not present on this system at all.
if [ -d /usr/lib/systemd ] && [ ! -f "$SERVICE_PATH" ] && [ ! -f "/usr/lib/systemd/user/ydotool.service" ]; then
  YDOTOOLD_BIN=$(command -v ydotoold 2>/dev/null || echo "/usr/bin/ydotoold")
  if [ -x "$YDOTOOLD_BIN" ] || [ -f "$YDOTOOLD_BIN" ]; then
    mkdir -p "$(dirname "$SERVICE_PATH")" 2>/dev/null || true
    if [ -d "$(dirname "$SERVICE_PATH")" ]; then
      cat > "$SERVICE_PATH" 2>/dev/null << SERVICEEOF || true
[Unit]
Description=ydotoold - ydotool daemon
After=graphical-session.target
PartOf=graphical-session.target

[Service]
ExecStartPre=/usr/bin/sleep 2
ExecStart=$YDOTOOLD_BIN
Restart=on-failure
RestartSec=1s

[Install]
WantedBy=graphical-session.target
SERVICEEOF
    fi
  fi
fi

# 4. Enable the service for the installing user
if [ -n "$REAL_USER" ]; then
  REAL_UID=$(id -u "$REAL_USER" 2>/dev/null || echo "")
  if [ -n "$REAL_UID" ]; then
    # systemctl --user requires XDG_RUNTIME_DIR
    export XDG_RUNTIME_DIR="/run/user/$REAL_UID"
    if [ -d "$XDG_RUNTIME_DIR" ]; then
      # Determine the correct service name
      SERVICE_NAME=""
      if [ -f "/usr/lib/systemd/user/ydotoold.service" ]; then
        SERVICE_NAME="ydotoold"
      elif [ -f "/usr/lib/systemd/user/ydotool.service" ]; then
        SERVICE_NAME="ydotool"
      fi
      if [ -n "$SERVICE_NAME" ]; then
        su - "$REAL_USER" -c "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR systemctl --user daemon-reload" 2>/dev/null || true
        su - "$REAL_USER" -c "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR systemctl --user enable $SERVICE_NAME" 2>/dev/null || true
      fi
    fi
  fi
fi

exit 0
