#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Builds the .deb package into dist/. Needs only dpkg-deb (always on Debian
# and Ubuntu) and python3 to read metadata.json; the version comes from its
# "version-name".
#
# Usage: packaging/build-deb.sh
set -eu
umask 022  # files 644, folders 755 inside the package

cd "$(dirname "$0")/.."

PACKAGE=gnome-shell-extension-gnome-system-monitor
UUID=$(python3 -c 'import json; print(json.load(open("metadata.json"))["uuid"])')
VERSION=$(python3 -c 'import json; print(json.load(open("metadata.json"))["version-name"])')
SHELL_MAJOR=$(python3 -c 'import json; print(max(int(v) for v in json.load(open("metadata.json"))["shell-version"]))')
SHELL_MIN=$(python3 -c 'import json; print(min(int(v) for v in json.load(open("metadata.json"))["shell-version"]))')
MAINTAINER='Yavuz Özgüven <yavuzozguven@hotmail.com>'
HOMEPAGE=https://github.com/yavuzozguven/gnome-system-monitor

BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
ROOT=$BUILD/root
EXT=$ROOT/usr/share/gnome-shell/extensions/$UUID
DOC=$ROOT/usr/share/doc/$PACKAGE

# The extension itself: only what GNOME Shell runs
install -d "$EXT" "$DOC" "$ROOT/DEBIAN"
install -m 644 metadata.json extension.js ring.js helper.js measure.js "$EXT/"

# Documentation, as Debian expects it
install -m 644 README.md "$DOC/"
cat > "$DOC/copyright" <<EOF
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: gnome-system-monitor
Source: $HOMEPAGE

Files: *
Copyright: $(date +%Y) $MAINTAINER
License: GPL-2+
 This program is free software; you can redistribute it and/or modify it
 under the terms of the GNU General Public License as published by the Free
 Software Foundation; either version 2 of the License, or (at your option)
 any later version.
 .
 On Debian systems, the complete text of the GNU General Public License
 version 2 can be found in "/usr/share/common-licenses/GPL-2".
EOF
cat > "$BUILD/changelog" <<EOF
$PACKAGE ($VERSION) unstable; urgency=medium

  * Release $VERSION. See $HOMEPAGE/releases

 -- $MAINTAINER  $(date -R)
EOF
gzip -9n -c "$BUILD/changelog" > "$DOC/changelog.gz"
chmod 644 "$DOC/copyright" "$DOC/changelog.gz"

SIZE=$(du -sk "$ROOT/usr" | cut -f1)
cat > "$ROOT/DEBIAN/control" <<EOF
Package: $PACKAGE
Version: $VERSION
Architecture: all
Maintainer: $MAINTAINER
Installed-Size: $SIZE
Depends: gnome-shell (>= $SHELL_MIN~), gnome-shell (<< $((SHELL_MAJOR + 1))~), gjs
Section: gnome
Priority: optional
Homepage: $HOMEPAGE
Description: GNOME Shell extension showing system usage as colour rings
 Click the top bar icon to see CPU, GPU, memory and disk usage as rings
 that change colour with the percentage. It adapts to the hardware: one ring
 per GPU (AMD, Intel, NVIDIA), and the disk under / is found through
 partitions, LUKS, LVM, RAID, Btrfs and ZFS. Measurements run only while the
 menu is open, and a sleeping GPU is never woken up.
 .
 After installing, log out and back in, then turn it on with:
 gnome-extensions enable $UUID
EOF

mkdir -p dist
OUT=dist/${PACKAGE}_${VERSION}_all.deb
dpkg-deb --root-owner-group -Zxz --build "$ROOT" "$OUT" >/dev/null
echo "$OUT"
