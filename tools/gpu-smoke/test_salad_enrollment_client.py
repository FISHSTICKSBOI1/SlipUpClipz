import base64
import contextlib
import io
import json
import os
import ssl
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch
from urllib.parse import urlsplit

import salad_enrollment_client as client
import salad_enrollment_key as key_module


LEASE = '12345678-1234-1234-1234-123456789abc'
ORIGIN = 'https://localhost'
PEM = '-----BEGIN CERTIFICATE-----\nfixture'
PENDING = (403, b'{"code":"pilot_enrollment_denied"}')


class EnrollmentClientTests(unittest.TestCase):
    def setUp(self):
        config = Path(__file__).resolve().parents[2] / 'tests/cloud-ai/pilot-config.fixture.json'
        self.enterContext(patch.dict(os.environ, {'SLIPUP_PILOT_CONFIG': str(config)}))
        self.challenge = (200, json.dumps({'attestationId': LEASE, 'nonce': '0' * 64, 'binding': {
            'organization': 'pilot-org', 'project': 'pilot-project', 'leaseId': LEASE,
            'instanceId': LEASE, 'groupId': LEASE, 'generationId': LEASE, 'deadline': 160_000}}))
        self.issued = (200, json.dumps({'workerGeneration': LEASE, 'expiresAt': 150_000,
                                       'certificate': PEM, 'caChain': PEM}))

    def run_polling(self, responses, *, code=None, deadline=130_000):
        elapsed = [0]
        output = io.StringIO()
        factory = Mock()
        with (patch.object(client.time, 'time', side_effect=lambda: 100 + elapsed[0]),
              patch.object(client.time, 'monotonic', side_effect=lambda: elapsed[0]),
              patch.object(client.time, 'sleep', side_effect=lambda delay: elapsed.__setitem__(
                  0, elapsed[0] + delay)) as sleep,
              patch.object(client, '_tls_context'),
              patch.object(client, '_post', side_effect=responses) as post,
              contextlib.redirect_stdout(output)):
            if code is None:
                self.assertIs(client.enroll(ORIGIN, PEM, deadline, lease=LEASE, context_factory=factory),
                              factory.return_value)
                factory.assert_called_once()
                error = None
            else:
                with self.assertRaisesRegex(client.EnrollmentError, f'^{code}$') as caught:
                    client.enroll(ORIGIN, PEM, deadline, lease=LEASE, context_factory=factory)
                factory.assert_not_called()
                error = caught.exception
        self.assertTrue(all(args == call(2.5) for args in sleep.call_args_list))
        operations = [args.args[2] for args in post.call_args_list]
        retry_lines = [json.loads(line) for line in output.getvalue().splitlines()[1:]]
        return operations, sleep.call_count, retry_lines, error

    def network_error(self, phase='connect', outcome='reset'):
        return client.EnrollmentError('enrollment_network_failed', phase=phase, outcome=outcome)

    def retry_line(self, consecutive, phase='connect', outcome='reset'):
        return {'rehearsal': 'challenge_retry', 'phase': phase, 'outcome': outcome,
                'consecutive': consecutive}

    def test_one_failure_between_pending_polls_then_approval(self):
        result = self.run_polling([PENDING, self.network_error(), PENDING, self.challenge, self.issued])
        self.assertEqual(result, (['challenge'] * 4 + ['complete'], 3, [self.retry_line(1)], None))

    def test_two_consecutive_failures_then_approval(self):
        result = self.run_polling([PENDING, self.network_error(), self.network_error(), self.challenge,
                                   self.issued])
        self.assertEqual(result, (['challenge'] * 4 + ['complete'], 3,
                                  [self.retry_line(1), self.retry_line(2)], None))

    def test_third_consecutive_failure_is_terminal(self):
        operations, waits, lines, error = self.run_polling(
            [PENDING, self.network_error(), self.network_error(), self.network_error('tls', 'timeout')],
            code='enrollment_network_failed')
        self.assertEqual((operations, waits, lines), (['challenge'] * 4, 3,
                                                      [self.retry_line(1), self.retry_line(2)]))
        self.assertEqual((error.phase, error.outcome, error.transient_failures), ('tls', 'timeout', 3))

    def test_pending_resets_the_failure_count(self):
        result = self.run_polling([PENDING, self.network_error(), self.network_error()] * 3
                                  + [self.challenge, self.issued])
        self.assertEqual(result, (['challenge'] * 10 + ['complete'], 9,
                                  [self.retry_line(1), self.retry_line(2)] * 3, None))

    def test_retry_wait_cannot_cross_startup_deadline(self):
        operations, waits, lines, _ = self.run_polling(
            [PENDING, self.network_error()], code='enrollment_startup_deadline', deadline=104_000)
        self.assertEqual((operations, waits, lines), (['challenge'] * 2, 1, [self.retry_line(1)]))

    def test_tls_verification_and_other_transport_failures_are_terminal(self):
        for outcome in ('tls_verify', 'other'):
            with self.subTest(outcome=outcome):
                operations, waits, lines, error = self.run_polling(
                    [PENDING, self.network_error('tls', outcome)], code='enrollment_network_failed')
                self.assertEqual((operations, waits, lines), (['challenge'] * 2, 1, []))
                self.assertEqual((error.phase, error.outcome, error.transient_failures), ('tls', outcome, 0))

    def test_unexpected_http_status_body_and_response_limit_are_terminal(self):
        for response, code in [
            ((429, b'private details'), 'enrollment_challenge_failed'),
            ((500, b'private details'), 'enrollment_challenge_failed'),
            ((413, b'private details'), 'enrollment_challenge_failed'),
            ((403, b'{"code":"other"}'), 'enrollment_challenge_failed'),
            ((403, b'invalid json'), 'enrollment_response_invalid'),
            ((200, b'invalid json'), 'enrollment_response_invalid'),
            (client.EnrollmentError('enrollment_response_limit'), 'enrollment_response_limit'),
        ]:
            with self.subTest(response=response):
                operations, waits, lines, _ = self.run_polling([PENDING, response], code=code)
                self.assertEqual((operations, waits, lines), (['challenge'] * 2, 1, []))

    def test_challenge_validation_reports_fixed_checks(self):
        for field, value, check in [
            ('nonce', 'private-invalid-nonce', 'nonce'),
            ('attestationId', None, 'attestation'),
            ('binding', [], 'binding'),
            (None, b'{"malformed":', 'json'),
        ]:
            with self.subTest(check=check):
                body = json.dumps(dict(json.loads(self.challenge[1]), **{field: value})) if field else value
                operations, _, _, error = self.run_polling([(200, body)], code='enrollment_response_invalid')
                self.assertEqual(operations, ['challenge'])
                self.assertEqual(error.check, check)
                self.assertIsNone(error.skew_bucket_s)

    def test_completion_validation_reports_fixed_checks_and_bounded_skew(self):
        challenge = json.loads(self.challenge[1])
        challenge['binding']['deadline'] = 900_000
        for field, value, check, bucket in [
            ('workerGeneration', 'wrong-generation', 'generation', None),
            ('expiresAt', True, 'expiry_type', None),
            ('expiresAt', 100_000, 'expiry_past', -600),
            ('expiresAt', 705_000, 'expiry_upper', 5),
            ('expiresAt', 10**400, 'expiry_upper', 600),
            ('certificate', None, 'certificate_pem', None),
            ('caChain', 'invalid PEM', 'ca_pem', None),
            (None, b'{"malformed":', 'json', None),
        ]:
            with self.subTest(check=check, bucket=bucket):
                body = json.dumps(dict(json.loads(self.issued[1]), **{field: value})) if field else value
                operations, _, _, error = self.run_polling([(200, json.dumps(challenge)), (200, body)],
                                                            code='enrollment_response_invalid')
                self.assertEqual(operations, ['challenge', 'complete'])
                self.assertEqual(error.check, check)
                self.assertEqual(error.skew_bucket_s, bucket)

    def test_expiry_over_binding_deadline_can_have_negative_skew(self):
        issued = dict(json.loads(self.issued[1]), expiresAt=160_001)
        _, _, _, error = self.run_polling([self.challenge, (200, json.dumps(issued))],
                                          code='enrollment_response_invalid')
        self.assertEqual((error.check, error.skew_bucket_s), ('expiry_upper', -540))

    def test_post_timeout_is_bounded_by_startup_deadline(self):
        with (patch.object(client.time, 'monotonic', return_value=10),
              patch.object(client.threading, 'Thread'),
              patch.object(client.queue, 'Queue') as queue_factory):
            results = queue_factory.return_value
            results.get.side_effect = client.queue.Empty
            with self.assertRaisesRegex(client.EnrollmentError, '^enrollment_startup_deadline$'):
                client._post(urlsplit(ORIGIN), Mock(), 'challenge', {}, 10.125)
        results.get.assert_called_once_with(timeout=0.125)

    def test_complete_transport_failure_is_never_retried(self):
        operations, waits, lines, error = self.run_polling(
            [PENDING, self.network_error(), self.challenge, self.network_error('http_read', 'eof')],
            code='enrollment_network_failed')
        self.assertEqual((operations, waits, lines), (['challenge'] * 3 + ['complete'], 2,
                                                      [self.retry_line(1)]))
        self.assertEqual((error.phase, error.outcome, error.transient_failures), ('http_read', 'eof', 0))

    def test_post_classifies_transport_errors_and_san_mismatches(self):
        for failure_at, failure, phase, outcome in [
            ('connect', ConnectionRefusedError('sensitive'), 'connect', 'refused'),
            ('connect', TimeoutError('sensitive'), 'connect', 'timeout'),
            ('handshake', ssl.SSLCertVerificationError('sensitive'), 'tls', 'tls_verify'),
            ('handshake', ssl.SSLError('sensitive'), 'tls', 'tls_io'),
            ('handshake', ssl.SSLEOFError('sensitive'), 'tls', 'eof'),
            ('san', None, 'tls', 'tls_verify'),
            ('write', BrokenPipeError('sensitive'), 'http_write', 'reset'),
            ('empty', None, 'http_read', 'eof'),
            ('malformed', None, 'http_read', 'other'),
            ('truncated', None, 'http_read', 'eof'),
        ]:
            with self.subTest(failure_at=failure_at, outcome=outcome):
                context = Mock()
                tls = context.wrap_socket.return_value
                tls.getpeercert.return_value = {'subjectAltName': [('DNS', 'localhost')]}
                wire = {'empty': b'', 'malformed': b'not an HTTP status\r\n'}
                tls.makefile.return_value = io.BytesIO(wire.get(
                    failure_at, b'HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\n\r\n{'))
                with patch.object(client.socket, 'create_connection', return_value=Mock()) as connect:
                    if failure_at == 'san':
                        tls.getpeercert.return_value = {'subjectAltName': [('DNS', 'wrong.example')]}
                    elif failure is not None:
                        target = {'connect': connect, 'handshake': tls.do_handshake,
                                  'write': tls.sendall}[failure_at]
                        target.side_effect = failure
                    with self.assertRaisesRegex(client.EnrollmentError, '^enrollment_network_failed$') as caught:
                        client._post(urlsplit(ORIGIN), context, 'challenge', {}, time.monotonic() + 10)
                self.assertEqual((caught.exception.phase, caught.exception.outcome), (phase, outcome))

    def test_memfds_are_used_and_closed_even_on_tls_failure(self):
        key = key_module.SaladEnrollmentKey()
        context = Mock()
        context.load_cert_chain.side_effect = OSError('simulated')
        with (patch.object(key_module.sys, 'platform', 'linux'),
              patch.object(os, 'MFD_CLOEXEC', 1, create=True),
              patch.object(os, 'memfd_create', side_effect=[8, 9], create=True) as memfd,
              patch.object(os, 'write', side_effect=lambda fd, data: len(data)) as write,
              patch.object(os, 'close') as close):
            with self.assertRaises(OSError):
                key.load_tls_certificate(context, PEM)
        self.assertEqual(memfd.call_args_list, [call('slipup-worker-key', 1), call('slipup-worker-cert', 1)])
        context.load_cert_chain.assert_called_once_with('/proc/self/fd/9', '/proc/self/fd/8')
        self.assertEqual(close.call_args_list, [call(9), call(8)])
        pem = write.call_args_list[0].args[1]
        der = base64.b64decode(b''.join(pem.splitlines()[1:-1]))
        self.assertEqual(len(der), 51)
        self.assertEqual(der[:7], bytes.fromhex('30310201010420'))
        self.assertNotIn(pem.decode(), repr(key))

    def test_polls_at_fixed_interval_and_stops_before_deadline(self):
        elapsed = [0]
        output = io.StringIO()
        clock = Mock(side_effect=lambda: elapsed[0])
        sleep = Mock(side_effect=lambda delay: elapsed.__setitem__(0, elapsed[0] + delay))
        with (patch.object(client.time, 'monotonic', clock), patch.object(client.time, 'time', return_value=100),
              patch.object(client.time, 'sleep', sleep), patch.object(client, '_tls_context'),
              patch.object(client, '_post', return_value=PENDING) as post, contextlib.redirect_stdout(output)):
            with self.assertRaisesRegex(client.EnrollmentError, '^enrollment_startup_deadline$'):
                client.enroll(ORIGIN, PEM, 106_000, lease=LEASE, context_factory=Mock())
        self.assertEqual(sleep.call_args_list, [call(2.5), call(2.5)])
        self.assertEqual([c.args[2] for c in post.call_args_list], ['challenge'] * 3)
        self.assertEqual([c.args[-1] for c in post.call_args_list], [6] * 3)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        fingerprint = json.loads(output.getvalue())
        self.assertEqual(set(fingerprint), {'lease', 'v', 'slipup_enrollment_key'})
        self.assertRegex(fingerprint['slipup_enrollment_key'], r'^[0-9a-f]{64}$')
        self.assertNotIn(post.call_args.args[3]['publicKey'], output.getvalue())

    def test_completion_denial_is_terminal_and_only_fixed_code_is_logged(self):
        now = int(time.time() * 1000)
        challenge = {'attestationId': LEASE, 'nonce': '0' * 64, 'binding': {
            'organization': 'pilot-org', 'project': 'pilot-project', 'leaseId': LEASE,
            'instanceId': LEASE, 'groupId': LEASE, 'generationId': LEASE, 'deadline': now + 60_000}}
        output, errors = io.StringIO(), io.StringIO()
        config = {'SLIPUP_PILOT_LEASE': LEASE, 'SLIPUP_PILOT_ENROLLMENT_ORIGIN': ORIGIN,
                  'SLIPUP_PILOT_CA_PEM': PEM, 'SLIPUP_PILOT_STARTUP_DEADLINE_MS': str(now + 30_000)}
        with (patch.dict(os.environ, config), patch.object(client.sys, 'platform', 'linux'),
              patch.object(client, '_tls_context'), contextlib.redirect_stdout(output),
              contextlib.redirect_stderr(errors), patch.object(client, '_post',
                  side_effect=[(200, json.dumps(challenge)), (403, b'private details')]) as post):
            self.assertEqual(client.main(), 1)
        self.assertEqual(errors.getvalue(), 'enrollment_denied\n')
        self.assertEqual([c.args[2] for c in post.call_args_list], ['challenge', 'complete'])
        proof = post.call_args.args[3]
        self.assertNotIn(proof['signature'], output.getvalue())
        self.assertNotIn(proof['publicKey'], output.getvalue())

    def test_non_linux_requires_injected_factory_before_creating_key(self):
        with patch.object(client.sys, 'platform', 'win32'), patch.object(client, 'SaladEnrollmentKey') as key:
            with self.assertRaisesRegex(client.EnrollmentError, '^enrollment_memfd_unavailable$'):
                client.enroll(ORIGIN, PEM, 1, lease=LEASE)
        key.assert_not_called()


if __name__ == '__main__':
    unittest.main()
