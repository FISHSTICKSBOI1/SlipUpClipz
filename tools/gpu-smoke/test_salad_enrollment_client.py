import base64
import contextlib
import io
import json
import os
import time
import unittest
from unittest.mock import Mock, call, patch

import salad_enrollment_client as client
import salad_enrollment_key as key_module


LEASE = '12345678-1234-1234-1234-123456789abc'
ORIGIN = 'https://localhost'
PEM = '-----BEGIN CERTIFICATE-----\nfixture'
PENDING = (403, b'{"code":"pilot_enrollment_denied"}')


class EnrollmentClientTests(unittest.TestCase):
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
            'organization': 'slipupclipz', 'project': 'default', 'leaseId': LEASE,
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
