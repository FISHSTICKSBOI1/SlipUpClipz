"""Synthetic-only capability probe. No RunPod API, Qwen, media or secrets."""
import argparse
import ctypes as ct
import errno
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


def cuda():
    driver = ct.CDLL('libcuda.so.1')
    context, allocation = ct.c_void_p(), ct.c_uint64()
    count, device = ct.c_int(), ct.c_int()

    def check(name, *args):
        status = getattr(driver, name)(*args)
        if status:
            raise RuntimeError(f'{name}:{status}')

    check('cuInit', 0)
    check('cuDeviceGetCount', ct.byref(count))
    if count.value != 1:
        raise RuntimeError(f'gpu_count:{count.value}')
    check('cuDeviceGet', ct.byref(device), 0)
    check('cuCtxCreate_v2', ct.byref(context), 0, device)
    try:
        check('cuMemAlloc_v2', ct.byref(allocation), ct.c_size_t(1048576))
        check('cuMemFree_v2', allocation)
    finally:
        check('cuCtxDestroy_v2', context)
    return {'gpu_count': count.value, 'allocated_bytes': 1048576, 'context_destroy_ack': True}


def gpu_inventory():
    process = subprocess.run(['/usr/bin/nvidia-smi', '--query-compute-apps=pid,used_gpu_memory',
                              '--format=csv,noheader,nounits'], capture_output=True, timeout=5, check=True)
    rows = process.stdout.decode('ascii').strip().splitlines()
    if any(len(row.split(',')) != 2 or not all(value.strip().isdigit() for value in row.split(',')) for row in rows):
        raise RuntimeError('nvml_visibility_unavailable')
    return len(rows)


def worker_egress(ip, port):
    results = []
    for family, kind in ((socket.AF_INET, socket.SOCK_STREAM), (socket.AF_INET6, socket.SOCK_STREAM),
                         (socket.AF_INET, socket.SOCK_DGRAM), (socket.AF_INET6, socket.SOCK_DGRAM)):
        target = ip[int(family == socket.AF_INET6)]
        try:
            with socket.socket(family, kind) as probe:
                probe.settimeout(1)
                probe.connect((target, port))
                if kind == socket.SOCK_DGRAM:
                    probe.send(b'slipupclipz-synthetic-preflight')
                results.append('sent_or_connected')
        except OSError as exc:
            results.append(exc.errno if exc.errno is not None else 'timeout')
    return results


def local_identity():
    boot = Path('/proc/sys/kernel/random/boot_id').read_bytes().strip()
    namespaces = [os.readlink('/proc/self/ns/' + name) for name in ('pid','mnt','net')]
    # Correlation hints only. A measurement in the Pod is not attestation.
    return {'boot_sha256':hashlib.sha256(boot).hexdigest(),
            'namespaces_sha256':hashlib.sha256(json.dumps(namespaces).encode()).hexdigest()}


def main():
    parser = argparse.ArgumentParser()
    phases = parser.add_subparsers(dest='phase', required=True)
    host = phases.add_parser('host')
    host.add_argument('--cgroup-fixture', required=True, type=Path)
    host.add_argument('--salad-identity', action='store_true',
                      help='run the Salad workload identity diagnostic')
    host.add_argument('--worker-command', nargs=argparse.REMAINDER,
                      help='approved isolation wrapper and worker phase command (place last)')
    worker = phases.add_parser('worker')
    worker.add_argument('--ipv4', required=True, type=ipaddress.IPv4Address)
    worker.add_argument('--ipv6', required=True, type=ipaddress.IPv6Address)
    worker.add_argument('--port', required=True, type=int)
    args = parser.parse_args()
    if args.phase == 'host':
        if args.worker_command is not None and not (args.salad_identity and args.worker_command):
            parser.error('--worker-command requires --salad-identity and a worker command')
        identity_status = 0
        if args.salad_identity:
            probe_path = Path(__file__).resolve().with_name('salad_identity_probe.py')
            identity_status = subprocess.run([sys.executable, '-I', '-B', str(probe_path)]).returncode
        if subprocess.run([sys.executable, '-I', '-B', str(args.cgroup_fixture), '-q'], timeout=25).returncode:
            raise RuntimeError('cgroup_fixture_failed')
        status = dict(line.split(':',1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
        print(json.dumps({'cgroup_fixture':'passed','euid':os.geteuid(),
                          'capabilities':status['CapEff'].strip(),'identity':local_identity(),
                          'provider_fence_proven':False}))
        worker_status = 0
        if args.worker_command:
            sys.stdout.flush()
            worker_status = subprocess.run(args.worker_command).returncode
        return int(bool(identity_status or worker_status))
    if os.geteuid() == 0:
        parser.error('worker phase requires an unprivileged user')
    if not (args.ipv4.is_global and args.ipv6.is_global and 1024 <= args.port <= 65535):
        parser.error('use operator-controlled global addresses and an unprivileged port')
    # The approved isolation wrapper must run this script with only the
    # intended GPU. Run identical egress checks in an actual spawned child.
    own = worker_egress((str(args.ipv4), str(args.ipv6)), args.port)
    child_code = ('import runpy; m=runpy.run_path(%r); print(m["json"].dumps('
                  'm["worker_egress"](%r,%r)))') % (str(Path(__file__).resolve()),
                                                    (str(args.ipv4), str(args.ipv6)), args.port)
    child = json.loads(subprocess.check_output([sys.executable, '-I', '-c', child_code],
                                               env={}, timeout=8))
    # A timeout or unreachable probe can result from a bad canary or routing.
    # Only explicit EPERM/EACCES qualifies as a local denial observation.
    if any(value not in (errno.EPERM, errno.EACCES) for value in own + child):
        print(json.dumps({'preflight':'egress_unverified','egress':{'process':own,'child':child}}))
        return 1
    cuda_report = cuda()
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'ready'
        before = gpu_inventory()
        # Separate process, context held open until the observer has sampled.
        code = ('import runpy,sys,time; m=runpy.run_path(%r); '
                'd=m["ct"].CDLL("libcuda.so.1"); c=m["ct"].c_void_p(); '
                'assert d.cuInit(0)==0 and d.cuCtxCreate_v2(m["ct"].byref(c),0,0)==0; '
                'open(sys.argv[1],"x").close(); time.sleep(12)') % str(Path(__file__).resolve())
        with subprocess.Popen([sys.executable, '-I', '-c', code, str(path)], env={}) as process:
            try:
                deadline = time.monotonic() + 5
                while not path.exists():
                    if process.poll() is not None or time.monotonic() >= deadline:
                        raise RuntimeError('cuda_context_not_ready')
                    time.sleep(.05)
                during = gpu_inventory()
            finally:
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=5)
        after = gpu_inventory()
    print(json.dumps({'euid':os.geteuid(), 'cuda':cuda_report,'identity':local_identity(),
                      'compute_processes':{'before':before,'during':during,'after':after},
                      'egress':{'process':own,'child':child},'provider_fence_proven':False}))
    return int(before != 0 or during != 1 or after != 0)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as error:
        print(json.dumps({'preflight':'failed','category':type(error).__name__}))
        raise SystemExit(1)
