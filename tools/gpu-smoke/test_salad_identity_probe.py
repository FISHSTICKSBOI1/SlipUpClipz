import base64
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import sys
from threading import Thread
import unittest
from unittest.mock import patch

import host_security_preflight as preflight
import salad_identity_probe as identity


HEADER = {'alg': 'ES256', 'kid': 'test-key', 'typ': 'JWT'}
CLAIMS = {
    'iss': 'https://salad.example', 'aud': ['pilot:enrollment'], 'exp': 120,
    'iat': 60, 'nbf': 61, 'organization_name': 'org',
    'project_id': 'project unsafe', 'machine_id': 'a' * 101,
    'custom': 'private-test-value',
}
# Synthetic compact JWT fixture signed with Node's OpenSSL-backed crypto module.
SIGNATURE = ('6VC5Y5C7Lk6Ft6hXN1P1YAQBWNIJPDBfpxRzEVhXWxbK'
             'A7JG__REbtVWn6Sj2vriLkQ1-i3owFboCyKhHezLQQ')
JWK = {
    'kty': 'EC', 'crv': 'P-256', 'kid': 'test-key',
    'x': 'axfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpY',
    'y': 'T-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU',
}
JWKS_URL = 'https://keys.example.invalid/jwks'


def compact_token(header=HEADER, signature=SIGNATURE):
    segments = [
        base64.urlsafe_b64encode(json.dumps(value, separators=(',', ':')).encode())
        .decode('ascii').rstrip('=')
        for value in (header, CLAIMS)
    ]
    return '.'.join([*segments, signature])



def imds(token):
    return json.dumps({'jwt': token}).encode()

class VerificationTests(unittest.TestCase):
    def test_rfc6979_p256_sha256_sample(self):
        public_key = (
            0x60FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB6,
            0x7903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299,
        )
        signature = bytes.fromhex(
            'EFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716'
            'F7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8'
        )
        self.assertTrue(identity.verify_es256(b'sample', signature, public_key))
        self.assertFalse(identity.verify_es256(b'sample', signature[:-1] + b'\x00', public_key))


class ProbeTests(unittest.TestCase):
    def setUp(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.server.requests.append((self.path, self.headers.get('Metadata')))
                self.send_response(self.server.status)
                self.send_header('Content-Length', str(len(self.server.body)))
                if self.server.status == 302:
                    self.send_header('Location', '/redirected')
                self.end_headers()
                self.wfile.write(self.server.body)

            def log_message(self, *_args):
                pass

        server = HTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(server.server_close)
        server.requests = []
        server.body = imds(compact_token())
        server.status = 200
        self.server = server
        thread = Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.imds_url = f'http://127.0.0.1:{server.server_port}/v1/token'

    def run_probe(self, jwks_url=JWKS_URL, key=JWK):
        real_fetch = identity.fetch

        def fetch(url, headers, error_code):
            if url == JWKS_URL:
                return json.dumps({'keys': [key]}).encode()
            self.assertEqual(url, self.imds_url)
            return real_fetch(url, headers, error_code)

        output = io.StringIO()
        with (
            patch.object(identity, 'IMDS_URL', self.imds_url),
            patch.object(identity, 'JWKS_URL', jwks_url),
            patch.object(identity, 'fetch', side_effect=fetch),
            redirect_stdout(output),
        ):
            status = identity.main()
        line, = output.getvalue().splitlines()
        return status, line

    def assert_error(self, error, **kwargs):
        status, line = self.run_probe(**kwargs)
        self.assertEqual(status, 1)
        self.assertEqual(json.loads(line), {'error': error})

    def test_success_reports_only_allowlisted_values(self):
        status, line = self.run_probe()
        self.assertEqual(status, 0)
        self.assertEqual(self.server.requests, [('/v1/token', 'true')])
        for secret in (compact_token(), SIGNATURE, CLAIMS['custom'],
                       CLAIMS['project_id'], CLAIMS['machine_id']):
            self.assertNotIn(secret, line)
        self.assertEqual(json.loads(line), {
            'header': HEADER,
            'claim_names': sorted(CLAIMS),
            'claims': {name: CLAIMS[name] for name in
                       ('iss', 'aud', 'exp', 'iat', 'nbf', 'organization_name')},
            'signature_valid': True,
            'lifetime_seconds': 60,
        })

    def test_imds_envelope_is_required(self):
        # Raw compact JWT (old assumption) and extra envelope keys are both rejected.
        for body in (compact_token().encode(), json.dumps({'jwt': compact_token(), 'x': 1}).encode(),
                     json.dumps({'token': compact_token()}).encode()):
            with self.subTest(body=body[:12]):
                self.server.body = body
                self.assert_error('invalid_token')

    def test_tampered_token_signature_is_rejected(self):
        self.server.body = imds(compact_token(signature='A' + SIGNATURE[1:]))
        self.assert_error('invalid_signature')

    def test_none_and_hs256_are_rejected(self):
        for alg in ('none', 'HS256'):
            with self.subTest(alg=alg):
                self.server.body = imds(compact_token(
                    {**HEADER, 'alg': alg}, '' if alg == 'none' else SIGNATURE,
                ))
                self.assert_error('unsupported_alg')

    def test_forbidden_headers_are_rejected(self):
        for name in ('jwk', 'jku', 'x5u', 'crit'):
            with self.subTest(name=name):
                self.server.body = imds(compact_token({**HEADER, name: None}))
                self.assert_error('forbidden_header')

    def test_unknown_kid_is_rejected(self):
        self.assert_error('unknown_kid', key={**JWK, 'kid': 'other-key'})

    def test_unconfigured_jwks_returns_only_its_error_code(self):
        self.assert_error('jwks_unconfigured', jwks_url=None)

    def test_imds_redirect_is_not_followed(self):
        self.server.status = 302
        self.server.body = b''
        self.assert_error('imds_fetch_failed_http_302')
        self.assertEqual(self.server.requests, [('/v1/token', 'true')])

    def test_imds_http_status_is_reported_as_number_only(self):
        for status in (403, 404):
            with self.subTest(status=status):
                self.server.status = status
                self.server.body = b'{"detail":"secret-ish provider text"}'
                self.assert_error(f'imds_fetch_failed_http_{status}')

    def test_imds_connection_refused_is_classified(self):
        self.server.shutdown()
        self.server.server_close()
        self.assert_error('imds_fetch_failed_refused')

    def test_imds_response_size_is_capped(self):
        self.server.body = b'x' * (identity.MAX_RESPONSE_BYTES + 1)
        self.assert_error('imds_fetch_failed_too_large')


class HostIntegrationTests(unittest.TestCase):
    def test_opt_in_runs_identity_and_host_then_invokes_the_worker_wrapper(self):
        wrapper = ['approved-wrapper', 'worker', '--port', '8443']
        argv = ['host_security_preflight.py', 'host', '--cgroup-fixture', 'fixture.py',
                '--salad-identity', '--worker-command', *wrapper]
        with (
            patch.object(sys, 'argv', argv),
            patch.object(preflight.Path, 'read_text', return_value='CapEff: 0\n'),
            patch.object(preflight.os, 'geteuid', return_value=0, create=True),
            patch.object(preflight, 'local_identity', return_value={}),
            patch.object(preflight.subprocess, 'run') as run,
            redirect_stdout(io.StringIO()),
        ):
            run.side_effect = [preflight.subprocess.CompletedProcess([], code) for code in (1, 0, 0)]
            self.assertEqual(preflight.main(), 1)
        identity_call, fixture_call, worker_call = run.call_args_list
        self.assertTrue(identity_call.args[0][-1].endswith('salad_identity_probe.py'))
        self.assertEqual(fixture_call.args[0][-2:], ['fixture.py', '-q'])
        self.assertEqual(worker_call.args[0], wrapper)


class ReviewHardeningTests(unittest.TestCase):
    def test_same_kid_on_rsa_and_ec_selects_the_es256_key(self):
        rsa = {'kty': 'RSA', 'kid': JWK['kid'], 'n': 'AQAB', 'e': 'AQAB'}
        body = json.dumps({'keys': [rsa, JWK]}).encode()
        self.assertEqual(len(identity.select_key(body, JWK['kid'])), 2)

    def test_two_es256_keys_with_same_kid_are_rejected(self):
        body = json.dumps({'keys': [JWK, dict(JWK)]}).encode()
        with self.assertRaises(identity.ProbeError):
            identity.select_key(body, JWK['kid'])

    def test_token_controlled_diagnostics_are_shape_limited(self):
        header = {'alg': 'ES256', 'typ': 'JWT', 'kid': 'k' * 65}
        claims = {'iss': 'x', 'Bad-Name': 1, 'ok_name': 2, **{f'c{i}': i for i in range(40)}}
        report = identity.redacted_report(header, claims)
        self.assertNotIn('kid', report['header'])
        self.assertNotIn('Bad-Name', report['claim_names'])
        self.assertLessEqual(len(report['claim_names']), 32)
