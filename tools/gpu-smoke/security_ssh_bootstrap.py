"""Draft no-install SSH bootstrap for an independently authenticated Pod terminal."""
import base64
import binascii
import os
from pathlib import Path
import subprocess
import sys


ACCOUNT = 'slipup-pilot'
STATE = Path('/run/slipup-security-ssh')
SSHD = '/usr/sbin/sshd'
KEYGEN = '/usr/bin/ssh-keygen'
PRIVSEP = Path('/run/sshd')


def authorized_key(value):
    fields = value.strip().split(' ')
    if len(fields) != 2 or fields[0] != 'ssh-ed25519':
        raise ValueError('one bare Ed25519 public key required')
    try:
        wire = base64.b64decode(fields[1], validate=True)
    except binascii.Error:
        raise ValueError('invalid Ed25519 public key') from None
    if len(wire) != 51 or not wire.startswith(b'\0\0\0\x0bssh-ed25519\0\0\0\x20'):
        raise ValueError('invalid Ed25519 public key')
    # Re-encode to keep the authorized_keys line free of injected options.
    return 'restrict ssh-ed25519 ' + base64.b64encode(wire).decode('ascii') + '\n'


def daemon_config():
    return f'''Port 22
HostKey {STATE}/host
HostKeyAlgorithms ssh-ed25519
PidFile {STATE}/sshd.pid
AuthorizedKeysFile {STATE}/authorized_keys
AllowUsers {ACCOUNT}
AuthenticationMethods publickey
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM yes
DisableForwarding yes
PermitTTY no
PermitUserRC no
PermitUserEnvironment no
StrictModes yes
MaxAuthTries 2
LoginGraceTime 15
Subsystem sftp internal-sftp
'''


def run(public_key):
    if os.geteuid() != 0 or sys.version_info < (3, 9):
        raise ValueError('trusted root management and Python 3.9+ required')
    payload = authorized_key(public_key)
    os.umask(0o077)
    STATE.mkdir(mode=0o755, exist_ok=False)
    STATE.chmod(0o755)  # Pubkey lookup runs with the target account's permissions.
    subprocess.run(['/usr/sbin/useradd','--create-home','--shell','/bin/sh',ACCOUNT],check=True,timeout=8)
    PRIVSEP.mkdir(mode=0o755,exist_ok=True)
    PRIVSEP.chmod(0o755)
    (STATE/'authorized_keys').write_text(payload,encoding='ascii')
    (STATE/'authorized_keys').chmod(0o644)
    subprocess.run([KEYGEN,'-q','-t','ed25519','-N','','-f',str(STATE/'host')],check=True,timeout=8)
    config = STATE/'sshd_config'
    config.write_text(daemon_config(),encoding='ascii')
    subprocess.run([SSHD,'-t','-f',str(config)],check=True,timeout=8)
    # The operator gets only this public key through the authenticated terminal.
    print((STATE/'host.pub').read_text(encoding='ascii').strip(),flush=True)
    os.execve(SSHD,[SSHD,'-D','-e','-f',str(config)],{'PATH':'/usr/sbin:/usr/bin:/sbin:/bin'})


if __name__ == '__main__':
    try:
        value = sys.stdin.buffer.read(257)
        if len(value) > 256:
            raise ValueError('public key exceeds input limit')
        run(value.decode('ascii'))
    except (OSError,ValueError,subprocess.SubprocessError):
        print('SSH bootstrap failed. Terminate the exact pilot Pod.',file=sys.stderr)
        raise SystemExit(1)
