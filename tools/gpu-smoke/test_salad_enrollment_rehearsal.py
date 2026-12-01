import io
import json
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import salad_enrollment_rehearsal as rehearsal

ENV = {
    'SLIPUP_PILOT_LEASE': '33333333-3333-4333-8333-333333333333',
    'SLIPUP_PILOT_CA_PEM': '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n',
    'SLIPUP_PILOT_STARTUP_DEADLINE_MS': '1900000000000',
    'SLIPUP_PILOT_ENROLL_HOST': 'cloud-ai-pilot-enroll.example.test',
    'SLIPUP_PILOT_WORKER_HOST': 'cloud-ai-pilot.example.test',
    'TUNNEL_SERVICE_TOKEN_ID': 'fixture-token-id.access',
    'TUNNEL_SERVICE_TOKEN_SECRET': 'fixture-token-secret-value',
}


class FakeProcess:
    def __init__(self, *args, **kwargs):
        self.args, self.kwargs = args, kwargs
        self.terminated = False

    def terminate(self):
        self.terminated = True

    def wait(self, timeout=None):
        return 0


class RehearsalTests(unittest.TestCase):
    def test_job_loop_requires_explicit_cli_flag(self):
        with patch.object(rehearsal, 'main', return_value=0) as main:
            self.assertEqual(rehearsal.cli([]), 0)
            main.assert_called_once_with(step5=False)
            main.reset_mock()
            self.assertEqual(rehearsal.cli(['--step5']), 0)
            main.assert_called_once_with(step5=True)

    def run_main(self, *, enroll=None, handshake=None, listening=True, cloudflared=True):
        spawned = []

        def popen(*args, **kwargs):
            process = FakeProcess(*args, **kwargs)
            spawned.append(process)
            return process

        out = io.StringIO()
        with patch.dict(os.environ, ENV, clear=False), \
             patch.object(rehearsal.preflight, 'observe', return_value={'purpose': 'host_preflight_only'}), \
             patch.object(rehearsal.preflight, 'identity', return_value={'error': 'imds_fetch_failed_http_500'}), \
             patch.object(rehearsal.os.path, 'isfile', return_value=cloudflared), \
             patch.object(rehearsal.os, 'access', return_value=cloudflared), \
             patch.object(rehearsal.subprocess, 'Popen', side_effect=popen), \
             patch.object(rehearsal, 'wait_listening', return_value=listening), \
             patch.object(rehearsal.client, 'enroll', side_effect=enroll or (lambda *a, **k: object())), \
             patch.object(rehearsal, 'mtls_handshake', side_effect=handshake or (lambda *a: 'TLSv1.3')), \
             redirect_stdout(out):
            code = rehearsal.main()
            leaked_env = [name for name in rehearsal.TOKEN_VARS if name in os.environ]
        return code, out.getvalue(), spawned, leaked_env

    def assert_no_secret(self, text, spawned):
        for secret in (ENV['TUNNEL_SERVICE_TOKEN_ID'], ENV['TUNNEL_SERVICE_TOKEN_SECRET']):
            self.assertNotIn(secret, text)
            for process in spawned:
                self.assertNotIn(secret, ' '.join(process.args[0]))

    def test_success_prints_fixed_lines_and_scopes_tokens_to_cloudflared(self):
        code, text, spawned, leaked = self.run_main()
        self.assertEqual(code, 0)
        codes = [json.loads(line).get('rehearsal') for line in text.splitlines()[2:]]
        self.assertEqual(codes, ['forwarders_ready', 'enrolled', 'mtls_accepted'])
        self.assertEqual(leaked, [], 'token variables must be removed from the worker environment')
        self.assertEqual(len(spawned), 2)
        for process in spawned:
            self.assertEqual(set(process.kwargs['env']), {'PATH', *rehearsal.TOKEN_VARS})
            self.assertTrue(process.terminated)
        self.assert_no_secret(text, spawned)

    def test_enrollment_failure_reports_only_the_fixed_code(self):
        def deny(*a, **k):
            raise rehearsal.client.EnrollmentError('enrollment_denied')
        code, text, spawned, _ = self.run_main(enroll=deny)
        self.assertEqual(code, 4)
        self.assertIn('"code": "enrollment_denied"', text)
        self.assertTrue(all(p.terminated for p in spawned))
        self.assert_no_secret(text, spawned)

    def test_validation_failure_reports_only_check_and_coarse_skew(self):
        def fail(*a, **k):
            raise rehearsal.client.EnrollmentError('enrollment_response_invalid',
                                                   check='expiry_upper', skew_bucket_s=5) from ValueError('private reply')

        code, text, spawned, _ = self.run_main(enroll=fail)
        self.assertEqual(code, 4)
        self.assertEqual(json.loads(text.splitlines()[-1]), {
            'rehearsal': 'enrollment_failed', 'code': 'enrollment_response_invalid',
            'check': 'expiry_upper', 'skew_bucket_s': 5,
        })
        self.assertNotIn('private reply', text)
        self.assert_no_secret(text, spawned)

    def test_transport_failure_reports_only_enum_and_integer_fields(self):
        def fail(*a, **k):
            error = rehearsal.client.EnrollmentError('enrollment_network_failed',
                                                       phase='tls', outcome='timeout')
            error.transient_failures = 3
            raise error from OSError('private host:port and header values')

        code, text, spawned, _ = self.run_main(enroll=fail)
        self.assertEqual(code, 4)
        self.assertEqual(json.loads(text.splitlines()[-1]), {
            'rehearsal': 'enrollment_failed', 'code': 'enrollment_network_failed',
            'phase': 'tls', 'outcome': 'timeout', 'transient_failures': 3,
        })
        self.assertNotIn('private host:port and header values', text)
        self.assert_no_secret(text, spawned)

    def test_mtls_rejection_and_missing_forwarder_fail_closed(self):
        def reject(*a):
            raise OSError('reset')
        self.assertEqual(self.run_main(handshake=reject)[0], 5)
        self.assertEqual(self.run_main(listening=False)[0], 3)
        self.assertEqual(self.run_main(cloudflared=False)[0], 2)

    def test_missing_configuration_starts_nothing(self):
        out = io.StringIO()
        with patch.dict(os.environ, {k: '' for k in ENV}, clear=False), \
             patch.object(rehearsal.preflight, 'observe', return_value={}), \
             patch.object(rehearsal.preflight, 'identity', return_value={}), \
             patch.object(rehearsal.subprocess, 'Popen') as popen, redirect_stdout(out):
            self.assertEqual(rehearsal.main(), 2)
        popen.assert_not_called()


if __name__ == '__main__':
    unittest.main()
