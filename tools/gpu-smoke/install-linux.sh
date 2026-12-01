#!/bin/sh
# Run from an extracted, reviewed bundle on Linux x86-64.
set -eu
umask 077
bundle_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cd "$bundle_dir"
test "$(uname -m)" = x86_64
test "$(uname -s)" = Linux
sha256sum --check --strict SHA256SUMS
mkdir runtime
tar -xzf cpython-linux.tar.gz -C runtime
runtime/python/bin/python3.11 -m venv runtime/venv
runtime/venv/bin/python -m pip --isolated --disable-pip-version-check install \
    --no-index --find-links host-wheelhouse --only-binary=:all: --require-hashes \
    -r requirements.linux-x86_64.lock
runtime/venv/bin/python -m pip --isolated --disable-pip-version-check check
runtime/venv/bin/python -B -E -s validate_linux.py
