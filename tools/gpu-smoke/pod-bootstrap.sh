# Runpod invokes this as root in the approved, disposable CUDA image.
set -eu
umask 077
test "$(id -u)" = 0
own_policy=0
if test -e /usr/sbin/policy-rc.d; then
    policy_status=0
    /usr/sbin/policy-rc.d ssh start || policy_status=$?
    test "$policy_status" -eq 101
else
    printf '#!/bin/sh\nexit 101\n' >/usr/sbin/policy-rc.d
    trap 'rm -f /usr/sbin/policy-rc.d' EXIT
    chmod 755 /usr/sbin/policy-rc.d
    own_policy=1
fi
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=0 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 update
apt-get install -y --no-install-recommends openssh-server python3 util-linux
if test "${PILOT_CUDA_TRACE:-0}" = 1; then
    apt-get install -y --no-install-recommends strace
fi

useradd -m -s /bin/sh pilot
install -d -m 700 -o pilot -g pilot /home/pilot/.ssh /pilot
install -d -m 755 /opt/slipupclipz-smoke /run/sshd
printf 'restrict %s\n' "$PILOT_USER_PUBLIC_KEY" >/home/pilot/.ssh/authorized_keys
chown pilot:pilot /home/pilot/.ssh/authorized_keys
printf '%s' "$PILOT_HOST_KEY_B64" | base64 -d >/etc/ssh/pilot_host_ed25519
printf '%s' "$PILOT_EGRESS_B64" | base64 -d >/opt/slipupclipz-smoke/deny_egress.py
chmod 644 /opt/slipupclipz-smoke/deny_egress.py
unset PILOT_USER_PUBLIC_KEY PILOT_HOST_KEY_B64 PILOT_EGRESS_B64 PILOT_CUDA_TRACE

cat >/etc/ssh/sshd_config.pilot <<'EOF'
Port 22
HostKey /etc/ssh/pilot_host_ed25519
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM yes
AllowUsers pilot
DisableForwarding yes
PermitTTY no
Subsystem sftp internal-sftp
EOF
/usr/sbin/sshd -t -f /etc/ssh/sshd_config.pilot
if test "$own_policy" -eq 1; then
    rm -f /usr/sbin/policy-rc.d
    trap - EXIT
fi
exec /usr/sbin/sshd -D -f /etc/ssh/sshd_config.pilot
