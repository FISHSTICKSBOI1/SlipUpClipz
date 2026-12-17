"""Compose one supervised rehearsal. No live entry point or bootstrap."""
import base64
import binascii
import hashlib
import hmac
import ipaddress
import time
from pathlib import Path

from security_experiment import ARTIFACTS, FINAL, canonical, matches_request, matching_spec, sha256, valid_id
from security_runpod_v2 import signed_report

REMOTE_ROOT = '/opt/slipup-security'
PYTHON = '/usr/bin/python3'
PROBE = 'tools/gpu-smoke/host_security_preflight.py'
FIXTURE = 'tests/cloud-ai/linux-cgroup-fixture.py'


def artifact_bytes(root, hashes):
    root = Path(root).resolve(strict=True)
    if set(hashes) != set(ARTIFACTS):
        raise ValueError('artifact inventory mismatch')
    result = {}
    for name in ARTIFACTS:
        source = (root / name).resolve(strict=True)
        if not source.is_relative_to(root) or not source.is_file():
            raise ValueError('artifact escapes staging root')
        with source.open('rb') as stream:
            binary = stream.read(65537)
        if len(binary) > 65536 or sha256(binary) != hashes[name]:
            raise ValueError('artifact integrity mismatch')
        result[name] = binary
    return result


def ssh_target(pod, pod_id, verified_key, expected_pin):
    """Build a known_hosts record from independently authenticated key material."""
    if not valid_id(pod_id) or pod.get('id') != pod_id or pod.get('status') != 'RUNNING':
        raise ValueError('unexpected Pod identity')
    direct = pod['ssh']['direct']
    host, port = ipaddress.IPv4Address(direct['host']), direct['port']
    fields = verified_key.split()
    if not host.is_global or type(port) is not int or not 1 <= port <= 65535 or len(fields) != 2 or fields[0] != 'ssh-ed25519':
        raise ValueError('invalid direct SSH endpoint or host key')
    try:
        binary = base64.b64decode(fields[1],validate=True)
    except binascii.Error:
        raise ValueError('invalid host key') from None
    if not binary.startswith(b'\0\0\0\x0bssh-ed25519\0\0\0\x20') or len(binary) != 51:
        raise ValueError('invalid Ed25519 host key')
    pin = 'SHA256:' + base64.b64encode(hashlib.sha256(binary).digest()).decode().rstrip('=')
    if not hmac.compare_digest(pin,expected_pin):
        raise ValueError('SSH host key mismatch')
    address = str(host)
    known = address if port == 22 else f'[{address}]:{port}'
    return address,port,f'{known} {fields[0]} {fields[1]}\n'


def probe_arguments(manifest, phase):
    command = [PYTHON,'-I','-B',f'{REMOTE_ROOT}/{PROBE}',phase]
    if phase == 'host':
        return command + ['--cgroup-fixture',f'{REMOTE_ROOT}/{FIXTURE}']
    if phase != 'worker':
        raise ValueError('unexpected probe phase')
    ipv4,ipv6,port,*_ = manifest['network']['canary']
    return command + ['--ipv4',ipv4,'--ipv6',ipv6,'--port',str(port)]


def valid_observation(phase, report):
    if not isinstance(report,dict) or report.get('provider_fence_proven') is not False:
        return False
    if phase == 'host':
        return report.get('cgroup_fixture') == 'passed' and report.get('euid') == 0
    cuda = report.get('cuda')
    egress = report.get('egress')
    return (type(report.get('euid')) is int and report['euid'] > 0 and
            cuda == {'gpu_count':1,'allocated_bytes':1048576,'context_destroy_ack':True} and
            report.get('compute_processes') == {'before':0,'during':1,'after':0} and
            isinstance(egress,dict) and all(isinstance(egress.get(k),list) and len(egress[k]) == 4
                                          and all(type(n) is int and n in (1,13) for n in egress[k])
                                          for k in ('process','child')))


def rehearse(experiment, provider, *, approval, staging, start_watchdog, deliver_handoff,
             connect_ssh, verified_key, audit_key, wait=time.sleep, finalize_timeout=35):
    """The provider must be a loopback HTTPS fixture. SSH is an injected fixture."""
    if provider.host not in ('localhost','127.0.0.1') or provider.context is None:
        raise ValueError('HTTPS rehearsal requires loopback')
    signed_report({},audit_key)  # Validate before authorizing.
    row,manifest = experiment.state()
    artifacts = artifact_bytes(staging,manifest['artifacts'])
    watchdog_bytes = Path(__file__).with_name('security_experiment.py').read_bytes()
    transport_bytes = Path(__file__).with_name('security_runpod_v2.py').read_bytes()
    if (sha256(watchdog_bytes) != manifest['watchdog_sha256'] or
            sha256(transport_bytes) != manifest['transport_sha256']):
        raise ValueError('watchdog or transport integrity mismatch')
    experiment.approve(**approval)
    try:
        start_watchdog()
        if deliver_handoff(experiment.operator_handoff()) is not True:
            raise ValueError('independent operator handoff required')
    except Exception:
        experiment.abandon_before_create()
        raise
    observations = {}
    outcome = 'inconclusive'
    try:
        pod_id = experiment.create(provider,run_id=manifest['run_id'],digest=row['digest'],
                                   read_artifact=artifacts.__getitem__,watchdog_bytes=watchdog_bytes,
                                   transport_bytes=transport_bytes)
        pod = provider.get(pod_id)
        row,_ = experiment.state()
        if not matches_request(pod,manifest,row['digest'],row['started']) or not matching_spec(pod,manifest):
            raise ValueError('unexpected SSH allocation')
        # Fixture transport must enforce this known_hosts record before
        # transfer. The reviewed fingerprint is checked even if the fixture
        # transport itself has no real SSH handshake.
        connection = connect_ssh(*ssh_target(pod,pod_id,verified_key,manifest['network']['ssh_host_fingerprint']))
        connection.transfer(REMOTE_ROOT,artifacts,manifest['artifacts'])

        def run_phase(phase, _pod, reviewed):
            result = connection.run(probe_arguments(reviewed,phase),cwd=REMOTE_ROOT)
            if valid_observation(phase,result):
                fields = ('cgroup_fixture','euid') if phase == 'host' else ('euid','cuda','compute_processes','egress')
                observations[phase] = {k:result[k] for k in fields}
                return True
            return False

        if experiment.probe(provider,run_phase):
            outcome = 'local_observations_passed'
    except Exception:
        if experiment.state()[0]['started'] is None:
            experiment.abandon_before_create()
        else:
            experiment.cleanup('launch_failed')
    finally:
        experiment.cleanup('rehearsal_finished')
    deadline = time.monotonic()+finalize_timeout
    while experiment.state()[0]['state'] not in FINAL and time.monotonic() < deadline:
        wait(.05)
    report = {**experiment.report(),'probe_outcome':outcome,'observations':observations,
              'cleanup_pending':experiment.state()[0]['state'] not in FINAL}
    # Fixture hooks may not smuggle arbitrary or oversized output into reports.
    if len(canonical(report).encode()) > 65536:
        raise ValueError('report limit exceeded')
    return signed_report(report,audit_key)
