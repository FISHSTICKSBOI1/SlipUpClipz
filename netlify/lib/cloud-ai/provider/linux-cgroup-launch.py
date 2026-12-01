"""Trusted Linux helper. A separate account runs the fixed workload."""
import ctypes
import json
import os
from pathlib import Path
import signal
import stat
import sys
import time
import uuid


def populated(group):
    events = dict(line.split() for line in (group / 'cgroup.events').read_text().splitlines())
    if events['populated'] not in ('0', '1'):
        raise RuntimeError('invalid cgroup events')
    return events['populated'] == '1'


def run(marker, deadline_ms, root, attempt, uid, gid, executable, args):
    deadline = time.monotonic() + max(0, int(deadline_ms) / 1000 - time.time())
    uid, gid = int(uid), int(gid)
    if str(uuid.UUID(attempt)) != attempt:
        raise RuntimeError('invalid attempt')
    if os.geteuid() != 0 or uid <= 0 or gid <= 0 or not os.path.isabs(executable):
        raise RuntimeError('invalid launcher configuration')
    root = Path(root)
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    cgroup_mounts = [Path(line.split()[4]) for line in mounts if ' - cgroup2 ' in line]
    if not root.is_absolute() or root.resolve(strict=True) != root or not any(
            root.is_relative_to(mount) for mount in cgroup_mounts):
        raise RuntimeError('cgroup v2 required')
    for location in (root, Path(marker).parent):
        info = location.stat()
        if info.st_uid != 0 or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            raise RuntimeError('unprotected launcher directory')
    if time.monotonic() >= deadline or os.path.exists(marker):
        return {'outcome': 'stopped_before_start'}
    group = root / attempt
    group.mkdir(mode=0o700)
    if not (group / 'cgroup.kill').is_file() or populated(group):
        raise RuntimeError('exclusive cgroup unavailable')
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    group_id = group.stat().st_ino
    child = os.fork()
    if child == 0:
        try:
            # The fork runs only this trusted bootstrap before containment.
            # No worker instructions run until membership and privilege drop succeed.
            (group / 'cgroup.procs').write_text(str(os.getpid()))
            linux = ctypes.CDLL(None, use_errno=True)
            if linux.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
                raise RuntimeError('no_new_privs failed')
            os.setgroups([])
            os.setgid(gid)
            os.setuid(uid)
            with open(os.devnull, 'wb') as sink:
                os.dup2(sink.fileno(), 2)
            os.execve(executable, [executable, *args], {})
        except BaseException:
            os._exit(126)

    status = None
    outcome = 'stopped'
    try:
        while time.monotonic() < deadline and not os.path.exists(marker):
            reaped, wait_status = os.waitpid(child, os.WNOHANG)
            if reaped:
                status = wait_status
                outcome = 'descendants_stopped' if populated(group) else 'exited'
                break
            time.sleep(0.02)
    finally:
        # The unreaped direct child cannot have its PID recycled. Kill a
        # bootstrap delayed before cgroup entry, then close the whole subtree.
        if status is None:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
            stop_by = time.monotonic() + 2
            while status is None:
                reaped, wait_status = os.waitpid(child, os.WNOHANG)
                if reaped:
                    status = wait_status
                elif time.monotonic() >= stop_by:
                    break
                else:
                    time.sleep(0.02)
        if outcome != 'exited':
            (group / 'cgroup.kill').write_text('1')
        stop_by = time.monotonic() + 2
        while populated(group) and time.monotonic() < stop_by:
            time.sleep(0.02)
        if status is None or populated(group) or group.stat().st_ino != group_id:
            raise RuntimeError('termination unverified')
        group.rmdir()
    return {'outcome': outcome, 'pid': child, 'created': f'{boot}:{group_id}',
            'exitCode': os.waitstatus_to_exitcode(status), 'active': 0}


if __name__ == '__main__':
    try:
        print(json.dumps(run(*sys.argv[1:8], sys.argv[8:])), file=sys.stderr, flush=True)
    except (OSError, RuntimeError, ValueError, KeyError):
        sys.exit(1)
