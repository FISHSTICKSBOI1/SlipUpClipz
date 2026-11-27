"""Explicit synthetic pilot enrollment for a Salad worker."""

import http.client
import ipaddress
import json
import os
import queue
import re
import socket
import ssl
import sys
import threading
import time
from urllib.parse import urlsplit

from salad_enrollment_key import SaladEnrollmentKey


_PATH = '/internal/cloud-ai/pilot/enrollment/'
_MAX_REPLY = 32768
_REQUEST_TIMEOUT = 4
_POLL_INTERVAL = 2.5
_MAX_TRANSIENT_FAILURES = 2
_TRANSIENT_OUTCOMES = frozenset(('timeout', 'refused', 'reset', 'eof', 'tls_io'))
_UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
_PEM_HEADER = ('-----BEGIN CERTIFICATE-----\n', '-----BEGIN CERTIFICATE-----\r\n')


class EnrollmentError(Exception):
    """Carry a fixed code and optional transport diagnostics."""

    def __init__(self, code, *, phase=None, outcome=None):
        super().__init__(code)
        self.phase = phase
        self.outcome = outcome
        self.transient_failures = 0


def _transport_outcome(error):
    if isinstance(error, ssl.SSLCertVerificationError):
        return 'tls_verify'
    if isinstance(error, TimeoutError):
        return 'timeout'
    if isinstance(error, ConnectionRefusedError):
        return 'refused'
    if (isinstance(error, (EOFError, ssl.SSLEOFError, ssl.SSLZeroReturnError,
                           http.client.RemoteDisconnected, http.client.IncompleteRead))
            or isinstance(error, ssl.SSLError)
            and getattr(error, 'reason', None) == 'UNEXPECTED_EOF_WHILE_READING'):
        return 'eof'
    if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
        return 'reset'
    if isinstance(error, ssl.SSLError):
        return 'tls_io'
    return 'other'


def _tls_context(ca_pem):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.maximum_version = ssl.TLSVersion.TLSv1_3
    context.hostname_checks_common_name = False
    context.load_verify_locations(cadata=ca_pem)
    return context


class _EnrollmentConnection(http.client.HTTPSConnection):
    active_socket = None
    phase = 'connect'
    status = None

    def connect(self):
        raw = socket.create_connection((self.host, self.port), self.timeout)
        self.active_socket = raw
        self.phase = 'tls'
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host,
                                                  do_handshake_on_connect=False)
        except BaseException:
            raw.close()
            raise
        self.active_socket = self.sock
        self.sock.do_handshake()
        try:
            host = ipaddress.ip_address(self.host)
        except ValueError:
            kind, name = 'DNS', self.host.lower()
        else:
            kind, name = 'IP Address', str(host)
        if not any(label == kind and value.lower() == name
                   for label, value in self.sock.getpeercert().get('subjectAltName', ())):
            raise ssl.SSLCertVerificationError('enrollment_hostname_mismatch')


def _post(target, context, operation, payload, deadline):
    now = time.monotonic()
    request_end = min(now + _REQUEST_TIMEOUT, deadline)
    if request_end <= now:
        raise EnrollmentError('enrollment_startup_deadline')
    connection = _EnrollmentConnection(target.hostname, target.port,
                                       timeout=request_end - now, context=context)
    results = queue.Queue(maxsize=1)

    def transport_failure(outcome):
        if operation == 'challenge' and connection.status not in (None, 200, 403):
            return EnrollmentError('enrollment_challenge_failed')
        if outcome == 'timeout' and time.monotonic() >= deadline:
            return EnrollmentError('enrollment_startup_deadline')
        return EnrollmentError('enrollment_network_failed', phase=connection.phase, outcome=outcome)

    # Bound DNS, TLS and incremental HTTP reads by one wall-clock budget.
    def exchange():
        try:
            connection.connect()
            if time.monotonic() >= request_end:
                return
            connection.phase = 'http_write'
            connection.request('POST', _PATH + operation, json.dumps(payload),
                               {'Content-Type': 'application/json'})
            connection.phase = 'http_read'
            with connection.getresponse() as response:
                connection.status = response.status
                body = response.read(_MAX_REPLY + 1)
                if len(body) > _MAX_REPLY:
                    raise EnrollmentError('enrollment_response_limit')
                if response.length:
                    raise http.client.IncompleteRead(body, response.length)
                results.put_nowait((response.status, body))
        except EnrollmentError as exc:
            results.put_nowait(exc)
        except Exception as exc:
            results.put_nowait(transport_failure(_transport_outcome(exc)))
        finally:
            connection.close()

    thread = threading.Thread(target=exchange, daemon=True)
    thread.start()
    try:
        result = results.get(timeout=max(0, request_end - time.monotonic()))
    except queue.Empty:
        active_socket = connection.active_socket
        if active_socket is not None:
            try:
                active_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        raise transport_failure('timeout') from None
    if isinstance(result, EnrollmentError):
        raise result
    if time.monotonic() >= deadline:
        raise EnrollmentError('enrollment_startup_deadline')
    return result


def _response(body):
    try:
        value = json.loads(body)
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except (ValueError, UnicodeError, RecursionError):
        raise EnrollmentError('enrollment_response_invalid') from None


def enroll(origin, ca_pem, startup_deadline_ms, *, lease=None, context_factory=None):
    """Return a CA-pinned mTLS context scoped to this worker's enrollment."""
    lease = os.environ.get('SLIPUP_PILOT_LEASE') if lease is None else lease
    if sys.platform != 'linux' and context_factory is None:
        raise EnrollmentError('enrollment_memfd_unavailable')
    try:
        target = urlsplit(origin)
        if (target.scheme != 'https' or not target.hostname or target.port == 0
                or target.username is not None or target.password is not None
                or target.path not in ('', '/') or target.query or target.fragment
                or not _UUID.fullmatch(lease or '') or type(startup_deadline_ms) is not int
                or not 0 < startup_deadline_ms < (1 << 53)):
            raise ValueError()
        context = _tls_context(ca_pem)
    except (TypeError, ValueError, OSError):
        raise EnrollmentError('enrollment_configuration') from None
    deadline = time.monotonic() + min(300, startup_deadline_ms / 1000 - time.time())
    if time.monotonic() >= deadline:
        raise EnrollmentError('enrollment_startup_deadline')
    key = SaladEnrollmentKey()
    print(key.fingerprint_line(lease), flush=True)
    public = {'publicKey': key.public_key}
    consecutive = 0
    while True:
        try:
            status, body = _post(target, context, 'challenge', public, deadline)
        except EnrollmentError as error:
            if error.outcome not in _TRANSIENT_OUTCOMES:
                error.transient_failures = consecutive
                raise
            consecutive += 1
            if consecutive > _MAX_TRANSIENT_FAILURES:
                error.transient_failures = consecutive
                raise
            print(json.dumps({'rehearsal': 'challenge_retry', 'phase': error.phase,
                              'outcome': error.outcome, 'consecutive': consecutive}), flush=True)
        else:
            if status == 200:
                break
            if status != 403 or _response(body) != {'code': 'pilot_enrollment_denied'}:
                raise EnrollmentError('enrollment_challenge_failed')
            consecutive = 0
        remaining = deadline - time.monotonic()
        if remaining <= _POLL_INTERVAL:
            raise EnrollmentError('enrollment_startup_deadline')
        time.sleep(_POLL_INTERVAL)

    try:
        challenge = _response(body)
        binding = challenge['binding']
        nonce, evidence = challenge['nonce'], challenge['attestationId']
        if (binding['leaseId'] != lease or binding['organization'] != 'slipupclipz'
                or binding['project'] != 'default' or not re.fullmatch(r'[a-f0-9]{64}', nonce)
                or not all(_UUID.fullmatch(value) for value in
                           (evidence, binding['generationId'], binding['instanceId'], binding['groupId']))
                or type(binding['deadline']) is not int or binding['deadline'] <= time.time() * 1000):
            raise ValueError()
        proof = key.prove(binding, nonce, evidence)
    except (KeyError, TypeError, ValueError):
        raise EnrollmentError('enrollment_response_invalid') from None
    status, body = _post(target, context, 'complete',
                         dict(public, nonce=nonce, evidence=evidence, signature=proof), deadline)
    if status != 200:
        raise EnrollmentError('enrollment_denied')
    try:
        issued = _response(body)
        now_ms = time.time() * 1000
        if (issued['workerGeneration'] != binding['generationId']
                or type(issued['expiresAt']) is not int
                or not now_ms < issued['expiresAt'] <= min(binding['deadline'], now_ms + 600_000)
                or not issued['certificate'].startswith(_PEM_HEADER)
                or not issued['caChain'].startswith(_PEM_HEADER)):
            raise ValueError()
        chain = issued['certificate'].rstrip() + '\n' + issued['caChain']
    except (KeyError, TypeError, ValueError, AttributeError):
        raise EnrollmentError('enrollment_response_invalid') from None
    if time.monotonic() >= deadline:
        raise EnrollmentError('enrollment_startup_deadline')
    try:
        if context_factory is None:
            key.load_tls_certificate(context, chain)
        else:
            context = context_factory(context, chain)
    except Exception:
        raise EnrollmentError('enrollment_tls_failed') from None
    if time.monotonic() >= deadline:
        raise EnrollmentError('enrollment_startup_deadline')
    return context


def main():
    try:
        enroll(os.environ['SLIPUP_PILOT_ENROLLMENT_ORIGIN'], os.environ['SLIPUP_PILOT_CA_PEM'],
               int(os.environ['SLIPUP_PILOT_STARTUP_DEADLINE_MS']))
        return 0
    except EnrollmentError as error:
        print(str(error), file=sys.stderr)
    except (KeyError, ValueError):
        print('enrollment_configuration', file=sys.stderr)
    except Exception:
        print('enrollment_failed', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
