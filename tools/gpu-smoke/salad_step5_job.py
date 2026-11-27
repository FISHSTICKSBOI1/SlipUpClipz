"""One synthetic job over the enrolled worker's loopback mTLS forwarder."""

import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import wave

from worker import HERE, PROMPT, REFERENCE_TEXT, verify_pilot_reference

PREFIX = '/internal/cloud-ai/pilot/'
MAX_WAV = 12 * 1024 * 1024
UUID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
SHA = re.compile(r'[a-f0-9]{64}')
STUB = 'SLIPUP_STEP5_REHEARSAL_STUB'


class JobError(Exception):
    pass


def rehearsal_allowed():
    return os.environ.get(STUB) == '1' and not any(
        key.upper().startswith(('SALAD', 'TUNNEL_SERVICE_TOKEN_', 'SLIPUP_PILOT_ENROLL_HOST',
                                'SLIPUP_PILOT_WORKER_HOST'))
        for key in os.environ
    )


class Deadline:
    def __init__(self, wall_ms):
        if type(wall_ms) is not int:
            raise JobError('assignment_invalid')
        self.wall_ms = wall_ms
        self.end = time.monotonic() + (wall_ms - time.time_ns() // 1_000_000) / 1000

    def left(self):
        left = min(self.end - time.monotonic(), (self.wall_ms - time.time_ns() // 1_000_000) / 1000)
        if left <= 0:
            raise JobError('deadline')
        return left


def request(context, port, route, limit, deadline, body=b'', headers=None):
    conn = http.client.HTTPSConnection('127.0.0.1', port, context=context,
                                        timeout=min(8, deadline.left()))
    try:
        conn.connect()
        peer = conn.sock

        def interrupt():
            try:
                peer.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

        timer = threading.Timer(min(8, deadline.left()), interrupt)
        timer.daemon = True
        timer.start()
        try:
            conn.request('POST', PREFIX + route, body=body, headers=headers or {})
            with conn.getresponse() as response:
                if response.status != 200:
                    raise ValueError('status')
                value = response.read(limit + 1)
                if len(value) > limit:
                    raise ValueError('response size')
        except OSError:
            deadline.left()
            raise
        finally:
            timer.cancel()
        deadline.left()
        return value
    finally:
        conn.close()


def assignment_fields(value, ceiling):
    if (not isinstance(value, dict) or value.get('text') != PROMPT or value.get('refText') != REFERENCE_TEXT
            or value.get('leaseId') != os.environ.get('SLIPUP_PILOT_LEASE')
            or not all(isinstance(value.get(key), str) and UUID.fullmatch(value[key])
                       for key in ('jobId', 'executionId', 'generationId', 'leaseId'))
            or not isinstance(value.get('referenceSha256'), str) or not SHA.fullmatch(value['referenceSha256'])
            or type(value.get('deadline')) is not int or value['deadline'] > ceiling):
        raise JobError('assignment_invalid')
    return value


def stub_generation(output):
    if not rehearsal_allowed():
        raise JobError('stub_forbidden')
    output.mkdir()
    with wave.open(str(output / 'output.wav'), 'wb') as wav:
        wav.setparams((1, 2, 24000, 0, 'NONE', ''))
        wav.writeframes(b''.join(struct.pack('<h', round(1200 * math.sin(2 * math.pi * 440 * i / 24000)))
                                 for i in range(12000)))


def generate(reference, sha256, output, deadline, rehearsal):
    if rehearsal:
        stub_generation(output)
        return
    # Do not inherit tunnel credentials, proxy settings or Python import overrides.
    env = {'PATH': '/usr/bin:/bin', 'HOME': str(output.parent), 'TMPDIR': str(output.parent),
           'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'}
    subprocess.run([sys.executable, '-I', '-B', str(HERE / 'worker.py'), 'run-once',
                    '--salad-step5', '--model', str(HERE / 'model'), '--reference', str(reference),
                    '--reference-sha256', sha256, '--output', str(output)],
                   env=env, cwd=HERE, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=deadline.left(), check=True)


def run(context, port, emit, *, rehearsal=False):
    """Use the same protocol and output contract in the image and local rehearsal."""
    stage = 'assignment_failed'
    try:
        if (rehearsal and not rehearsal_allowed()) or (not rehearsal and STUB in os.environ):
            raise JobError('stub_forbidden')
        ceiling = int(os.environ['SLIPUP_PILOT_STARTUP_DEADLINE_MS'])
        initial = Deadline(ceiling)
        value = json.loads(request(context, port, 'assignment', 4096, initial))
        job = assignment_fields(value, ceiling)
        deadline = Deadline(job['deadline'])
        deadline.left()
        emit('assigned')
        execution = job['executionId']
        sha256 = job['referenceSha256']
        stage = 'reference_failed'
        with tempfile.TemporaryDirectory(prefix='slipup-step5-') as scratch:
            reference = Path(scratch, 'reference.wav')
            reference.write_bytes(request(context, port, 'reference/' + execution, 1024 * 1024, deadline))
            verify_pilot_reference(reference, sha256)
            stage = 'generation_failed'
            output = Path(scratch, 'output')
            started = time.monotonic()
            generate(reference, sha256, output, deadline, rehearsal)
            seconds = round(time.monotonic() - started, 3)
            deadline.left()
            wav_path = output / 'output.wav'
            with wav_path.open('rb') as handle:
                wav = handle.read(MAX_WAV + 1)
            with wave.open(str(wav_path), 'rb') as audio:
                duration = audio.getnframes() / audio.getframerate()
            if len(wav) > MAX_WAV or not 0.3 <= duration <= 30:
                raise ValueError('generation size')
            emit('generated', duration_s=round(duration, 6), gen_seconds=seconds)
            stage = 'upload_failed'
            headers = {'content-type': 'audio/wav', 'x-pilot-generation': job['generationId'],
                       'x-pilot-lease': job['leaseId'], 'x-pilot-sha256': hashlib.sha256(wav).hexdigest()}
            while True:
                result = json.loads(request(context, port, 'result/' + execution, 4096, deadline, wav, headers))
                if result == {'received': True}:
                    break
                if result != {'pending': True}:
                    raise ValueError('result')
                time.sleep(min(2, deadline.left()))
        emit('uploaded')
        return 0
    except JobError as error:
        emit('job_failed', code=str(error))
    except subprocess.TimeoutExpired:
        emit('job_failed', code='deadline')
    except Exception:
        emit('job_failed', code=stage)
    return 6
