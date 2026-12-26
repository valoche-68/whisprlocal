#!/usr/bin/env bash
# Run after the Node tests. Packaging rebuilds native modules for Electron.
set -euo pipefail
test "${CIRCLE_BRANCH:-}" = main
test ! -d .github/upstream-conflicts
test "$(git rev-parse HEAD)" = "$CIRCLE_SHA1"
version=$(node -p "require('./package.json').version")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT

# Ubuntu 22.04 keeps the GLIBC baseline. Use a newer, static QEMU for Electron.
curl -fsSL --retry 3 -o "$tools/qemu.deb" \
  'https://deb.debian.org/debian/pool/main/q/qemu/qemu-user_10.0.13+ds-0+deb13u1_amd64.deb'
echo "ca6ede739327a20ae5a3498230c8a3a9a072c586e131bc6bcc1201eb1725e336  $tools/qemu.deb" | sha256sum -c -
dpkg-deb -x "$tools/qemu.deb" "$tools"
export PATH="$tools/usr/bin:$PATH"
qemu-x86_64 --version

export OPENWHISPR_VERIFY_SQLITE_BASELINE=1
export CSC_IDENTITY_AUTO_DISCOVERY=false
export ONNXRUNTIME_NODE_INSTALL=skip
node node_modules/electron/install.js
node node_modules/ffmpeg-static/install.js
npm run build:linux -- --publish never
test -x dist/linux-unpacked/resources/bin/linux-text-monitor
ELECTRON_RUN_AS_NODE=1 dist/linux-unpacked/whisprlocal-app scripts/whisprlocal/check-packaged-vad.cjs
dist/linux-unpacked/resources/bin/qdrant-linux-x64 --version
mkdir release
cp dist/"WhisprLocal-$version-linux-x64."{deb,AppImage,tar.gz} dist/latest-linux.yml release/
cd release
test -s latest-linux.yml
sha256sum "WhisprLocal-$version-linux-x64."{deb,AppImage,tar.gz} | tee SHA256SUMS
