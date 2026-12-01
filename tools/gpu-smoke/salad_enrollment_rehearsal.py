"""Synthetic enrollment inside the Salad container, with the job loop enabled by --step5.

1. Print the existing preflight capability and identity lines.
2. Start two `cloudflared access tcp` forwarders (enrollment and worker routes) with the Access
   service token taken from the environment; their output is discarded, never logged.
3. Enroll with the log-attested client (fingerprint line, operator-approved permit, proof of
   possession, short-lived certificate loaded through Linux memfd).
4. Prove the issued certificate with one mTLS handshake against the existing worker listener.
5. With --step5, run the job loop using that certificate before stopping the forwarders.
Prints only fixed lines. Exits non-zero on any failure; the container command then idles until
the supervisor stops the group.
"""

import argparse
import json
import os
import socket
import ssl
import subprocess
import sys
import time

import salad_enrollment_client as client
import salad_host_preflight as preflight

CLOUDFLARED = '/opt/qwen/bin/cloudflared'
ENROLL_PORT = 45491
WORKER_PORT = 45492
TOKEN_VARS = ('TUNNEL_SERVICE_TOKEN_ID', 'TUNNEL_SERVICE_TOKEN_SECRET')
REQUIRED = ('SLIPUP_PILOT_LEASE', 'SLIPUP_PILOT_CA_PEM', 'SLIPUP_PILOT_STARTUP_DEADLINE_MS',
            'SLIPUP_PILOT_ENROLL_HOST', 'SLIPUP_PILOT_WORKER_HOST', *TOKEN_VARS)


def line(status, **fields):
    print(json.dumps({"rehearsal": status, **fields}, sort_keys=True), flush=True)


def forwarder(hostname, port, token_env):
    # Only the token variables and a minimal PATH reach cloudflared; outputs are discarded.
    env = {'PATH': '/usr/bin:/bin', **token_env}
    return subprocess.Popen(
        [CLOUDFLARED, 'access', 'tcp', '--hostname', hostname, '--url', f'127.0.0.1:{port}'],
        env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        close_fds=True)


def wait_listening(port, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=1):
                return True
        except OSError:
            time.sleep(0.5)
    return False


def mtls_handshake(context, port):
    # A completed handshake with the worker listener (which requires a verified client
    # certificate) proves the issued certificate; no application request is sent.
    with socket.create_connection(('127.0.0.1', port), timeout=5) as raw:
        with context.wrap_socket(raw, server_hostname='127.0.0.1') as tls:
            tls.do_handshake()
            return tls.version()


def run_enrolled_job(context, port, *, step5=False, rehearsal=False):
    try:
        version = mtls_handshake(context, port)
    except (OSError, ssl.SSLError):
        line('mtls_rejected')
        return 5
    line('mtls_accepted', tls=version if version in ('TLSv1.2', 'TLSv1.3') else 'other')
    if step5 or rehearsal:
        import salad_step5_job
        return salad_step5_job.run(context, port, line, rehearsal=rehearsal)
    return 0


def main(*, step5=False):
    print(json.dumps(preflight.observe(), sort_keys=True), flush=True)
    print(json.dumps({'salad_identity': preflight.identity()}, sort_keys=True), flush=True)
    if any(not os.environ.get(name) for name in REQUIRED):
        line('configuration_missing')
        return 2
    token_env = {name: os.environ.pop(name) for name in TOKEN_VARS}
    if not (os.path.isfile(CLOUDFLARED) and os.access(CLOUDFLARED, os.X_OK)):
        line('cloudflared_missing')
        return 2
    processes = [forwarder(os.environ['SLIPUP_PILOT_ENROLL_HOST'], ENROLL_PORT, token_env),
                 forwarder(os.environ['SLIPUP_PILOT_WORKER_HOST'], WORKER_PORT, token_env)]
    token_env.clear()
    try:
        if not (wait_listening(ENROLL_PORT, 30) and wait_listening(WORKER_PORT, 30)):
            line('forwarder_unavailable')
            return 3
        line('forwarders_ready')
        try:
            context = client.enroll(f'https://127.0.0.1:{ENROLL_PORT}', os.environ['SLIPUP_PILOT_CA_PEM'],
                                    int(os.environ['SLIPUP_PILOT_STARTUP_DEADLINE_MS']))
        except client.EnrollmentError as error:
            fields = {}
            if error.phase is not None:
                fields = {'phase': error.phase, 'outcome': error.outcome,
                          'transient_failures': error.transient_failures}
            if error.check is not None:
                fields['check'] = error.check
            if error.skew_bucket_s is not None:
                fields['skew_bucket_s'] = error.skew_bucket_s
            line('enrollment_failed', code=str(error), **fields)
            return 4
        line('enrolled')
        return run_enrolled_job(context, WORKER_PORT, step5=step5)
    finally:
        for process in processes:
            process.terminate()
        for process in processes:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()


def cli(argv=None):
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('--step5', action='store_true')
    return main(step5=parser.parse_args(argv).step5)


if __name__ == '__main__':
    sys.exit(cli())
