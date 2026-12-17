set -eu
test "$(id -un)" = pilot
test "$(uname -m)" = x86_64
test "$(nproc)" -ge 4
test "$(df -PB1 /pilot | awk 'NR==2 {print $4}')" -ge 18000000000
ram=$(awk '/^MemTotal:/ {print $2 * 1024}' /proc/meminfo)
awk -v ram="$ram" 'BEGIN {exit ram < 34359738368}'
for limit in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
    if test -r "$limit"; then
        value=$(cat "$limit")
        if test "$value" != max; then test "$value" -ge 34359738368; fi
    fi
done
test "$(nvidia-smi --query-gpu=name --format=csv,noheader)" = 'NVIDIA GeForce RTX 4090'
vram=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits)
# A 24 GB RTX 4090 can report slightly under 24,576 MiB after driver reservations.
test "$vram" -ge 24000
driver=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader)
test "$(printf '%s\n' 560.35.05 "$driver" | sort -V | head -n 1)" = 560.35.05
printf 'hardware %s %s %s %s\n' "$driver" "$vram" "$(nproc)" "$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
/usr/bin/python3 -I /opt/slipupclipz-smoke/deny_egress.py --probe
