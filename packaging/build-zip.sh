#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Builds the zip to upload to extensions.gnome.org into dist/. Needs only
# gnome-extensions (comes with GNOME Shell).
#
# Usage: packaging/build-zip.sh
set -eu
umask 022

cd "$(dirname "$0")/.."
mkdir -p dist
# extension.js and metadata.json are always packed; the rest is named here
gnome-extensions pack --force --out-dir=dist \
    --extra-source=ring.js \
    --extra-source=helper.js \
    --extra-source=measure.js \
    --extra-source=LICENSE \
    .
ls dist/*.shell-extension.zip
