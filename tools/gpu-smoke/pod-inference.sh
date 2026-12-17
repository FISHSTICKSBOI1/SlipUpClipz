# Runs as pilot via pinned SSH. The runner selects the kernel policy.
set -eu
umask 077
cd /pilot
mkdir -m 700 diagnostics private model

capture_stream() {
    # Drain after the cap so truncation never sends SIGPIPE to the workload.
    head -c 16384 > "$1"
    cat >/dev/null
}

run_stage() {
    stage=$1
    shift
    prefix=diagnostics/$stage
    started=$(date +%s)
    printf 'started\n' > "$prefix.status"
    mkfifo "$prefix.out.pipe" "$prefix.err.pipe"
    capture_stream "$prefix.stdout" < "$prefix.out.pipe" &
    out_pid=$!
    capture_stream "$prefix.stderr" < "$prefix.err.pipe" &
    err_pid=$!
    status=0
    ( "$@" ) > "$prefix.out.pipe" 2> "$prefix.err.pipe" || status=$?
    wait "$out_pid"
    wait "$err_pid"
    printf 'finished %s %s\n' "$status" "$(( $(date +%s) - started ))" > "$prefix.status"
    return "$status"
}

verify_bundle() {
    printf '%s\n' '46ed6fe6156b7dcac03a6e859ee8e516f8e85242a8582e3f96ebd30c404709bd  slipupclipz-gpu-smoke-linux-x86_64.tar' | sha256sum -c -
}

run_stage bundle_integrity verify_bundle
run_stage bundle_extract tar -xf slipupclipz-gpu-smoke-linux-x86_64.tar
run_stage model_extract tar -xf qwen-model.tar -C model
run_stage dependencies sh install-linux.sh
PY=/pilot/runtime/venv/bin/python
REF=af348bcbf8bb7918564b44632418cbc83b7095c036ef57ad88a7767cd7676938
run_stage model_reference "$PY" -B worker.py verify --model /pilot/model --reference reference.espeak-ng.wav --reference-sha256 "$REF"
run_stage cuda "$PY" -B cuda-probe.py
run_stage inference sh run-once.sh "$PY" /pilot/model /pilot/reference.espeak-ng.wav "$REF" /pilot/private/attempt-1
# Return the bounded worker receipt over the inference SSH session. The
# downloadable log is optional and must not gate WAV retrieval.
cp diagnostics/inference.stdout private/attempt-1.log || :
cat diagnostics/inference.stdout
