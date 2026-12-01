#!/bin/sh
set -eu
umask 077
export PYTHONDONTWRITEBYTECODE=1
if [ "$#" -ne 5 ]; then
    echo 'Expected Python, model directory, reference WAV, reference SHA-256, and new output directory' >&2
    exit 2
fi
worker_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
exec timeout --signal=TERM --kill-after=10s 300s "$1" -B -E -s "$worker_dir/worker.py" \
    run-once --model "$2" --reference "$3" --reference-sha256 "$4" --output "$5"
