import gzip
import io
import json
import sys
import tarfile
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import derive_salad_enrollment_slim_oci as slim
import derive_salad_probe_oci as probe
import push_oci_layout


def layer(names, *, links=None):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w') as tar:
        for name in names:
            info = tarfile.TarInfo(name)
            data = b'x'
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for name, target in (links or {}).items():
            info = tarfile.TarInfo(name)
            info.type = tarfile.SYMTYPE
            info.linkname = target
            tar.addfile(info)
    return gzip.compress(raw.getvalue(), mtime=0)


class SlimRuntimeFilter(unittest.TestCase):
    def test_keeps_interpreter_and_drops_site_packages_and_worker(self):
        for name in ('opt/qwen/python/python/bin/python3.11', 'opt/qwen/python/python/lib/python3.11/ssl.py',
                     'opt/qwen/venv/bin/python', 'opt/qwen/venv/pyvenv.cfg'):
            self.assertTrue(slim.runtime_member(name), name)
        for name in ('opt/qwen/venv/lib/python3.11/site-packages/torch/__init__.py',
                     'opt/qwen/venv/bin/pip', 'opt/qwen/dependency-inventory.json', 'opt/qwen/.wh.cpython-linux.tar.gz',
                     'opt/qwen/model/weights.safetensors', 'opt/qwen/worker.py'):
            self.assertFalse(slim.runtime_member(name), name)

    def test_filtered_layer_is_deterministic_and_excludes_packages(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'layer.tar.gz'
            path.write_bytes(layer(['opt/qwen/python/python/bin/python3.11',
                                    'opt/qwen/venv/lib/python3.11/site-packages/torch/__init__.py',
                                    'opt/qwen/venv/pyvenv.cfg']))
            first = slim.runtime_layer(path)
            self.assertEqual(first, slim.runtime_layer(path))
            with tarfile.open(fileobj=io.BytesIO(first[0])) as tar:
                self.assertEqual(tar.getnames(), ['opt/qwen/python/python/bin/python3.11', 'opt/qwen/venv/pyvenv.cfg'])

    def test_pins(self):
        self.assertIn(slim.SOURCE_MANIFEST, push_oci_layout.ALLOWED_DIGESTS)
        self.assertEqual(slim.CLOUDFLARED_SHA256, '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf')


class SlimDerivation(unittest.TestCase):
    def setUp(self):
        self.contexts = ExitStack()
        self.addCleanup(self.contexts.close)
        self.root = Path(self.contexts.enter_context(tempfile.TemporaryDirectory()))
        self.source = self.root / 'source'
        (self.source / 'blobs' / 'sha256').mkdir(parents=True)
        self.cloudflared = self.root / 'cloudflared'
        self.cloudflared.write_bytes(b'fixture cloudflared')

        source_layers = {
            0: layer(['bin/sh', 'bin/sleep']),
            1: layer(['etc/ssl/certs/ca-certificates.crt']),
            3: layer(['etc/ld.so.conf.d/nvidia.conf']),
            14: layer(['etc/passwd']),
            11: layer(
                ['opt/qwen/python/python/bin/python3.11', 'opt/qwen/python/python/lib/python3.11/ssl.py',
                 'opt/qwen/venv/lib/python3.11/site-packages/torch/__init__.py'],
                links={'opt/qwen/venv/bin/python': 'python3.11',
                       'opt/qwen/venv/bin/python3.11': '/opt/qwen/python/python/bin/python3.11'}),
            19: layer(['opt/qwen/salad_enrollment_client.py']),
        }
        placeholder = layer([])
        layer_bytes = [source_layers.get(i, placeholder) for i in range(20)]
        self.source_config = {
            'architecture': 'amd64', 'os': 'linux',
            'config': {'User': '10001:10001', 'WorkingDir': '/opt/qwen', 'Env': ['PATH=/usr/bin'],
                       'Entrypoint': ['/opt/qwen/venv/bin/python', '-B', '/opt/qwen/salad_host_preflight.py']},
            'rootfs': {'type': 'layers', 'diff_ids': [slim.sha(gzip.decompress(data)) for data in layer_bytes]},
            'history': [{'created_by': f'v4 layer {i}'} for i in range(20)],
        }
        self.source_manifest = {
            'schemaVersion': 2,
            'config': self.source_blob('config.v1+json', json.dumps(self.source_config).encode()),
            'layers': [self.source_blob('layer.v1.tar+gzip', data) for data in layer_bytes],
        }
        descriptor = self.source_blob('manifest.v1+json', json.dumps(self.source_manifest).encode())
        (self.source / 'index.json').write_text(json.dumps({'manifests': [descriptor]}))
        self.contexts.enter_context(patch.multiple(
            slim, SOURCE_MANIFEST=descriptor['digest'],
            KEEP=tuple((i, self.source_manifest['layers'][i]['digest']) for i, _ in slim.KEEP),
            RUNTIME=(11, self.source_manifest['layers'][11]['digest']),
            ENROLLMENT=(19, self.source_manifest['layers'][19]['digest']),
        ))

    def source_blob(self, media_type, data):
        digest = slim.sha(data)
        slim.blob(self.source, digest).write_bytes(data)
        return {'mediaType': slim.MEDIA + media_type, 'digest': digest, 'size': len(data)}

    def read_layout(self, output):
        descriptor, = json.loads((output / 'index.json').read_text())['manifests']
        manifest = json.loads(slim.verified(output, descriptor).read_bytes())
        config = json.loads(slim.verified(output, manifest['config']).read_bytes())
        return manifest, config

    def accept_fixture_cloudflared(self):
        # Substitute the expected hash only in tests. The builder and verifier both hash the bytes.
        fixture_pin = slim.sha(self.cloudflared.read_bytes())[7:]
        self.contexts.enter_context(patch.object(probe, 'CLOUDFLARED_SHA256', fixture_pin))
        self.contexts.enter_context(patch.object(slim, 'CLOUDFLARED_SHA256', fixture_pin))

    def derive_cli(self, output, *extra_args):
        args = ['derive', '--source', str(self.source), '--output', str(output), *extra_args]
        with patch.object(sys, 'argv', args), redirect_stdout(io.StringIO()) as stdout:
            slim.main()
        return json.loads(stdout.getvalue())['manifest']

    def test_v1_keeps_original_enrollment_blob_and_metadata(self):
        output = self.root / 'v1'
        with patch.object(probe, 'layer', side_effect=AssertionError('unexpected enrollment rebuild')):
            self.derive_cli(output)
        manifest, config = self.read_layout(output)
        for output_index, source_index in enumerate((0, 1, 3, 14, 11, 19)):
            if source_index == 11:
                continue
            descriptor = self.source_manifest['layers'][source_index]
            self.assertEqual(manifest['layers'][output_index], descriptor)
            self.assertEqual(slim.verified(output, descriptor).read_bytes(),
                             slim.verified(self.source, descriptor).read_bytes())
            self.assertEqual(config['rootfs']['diff_ids'][output_index],
                             self.source_config['rootfs']['diff_ids'][source_index])
            self.assertEqual(config['history'][output_index], self.source_config['history'][source_index])
        with self.assertRaisesRegex(SystemExit, 'output exists'):
            self.derive_cli(output)

    def test_v2_replaces_only_enrollment_and_is_deterministic(self):
        self.accept_fixture_cloudflared()
        v1, v2, repeat = (self.root / name for name in ('v1', 'v2', 'repeat'))
        slim.derive(self.source, v1)
        first_digest = self.derive_cli(v2, '--cloudflared', str(self.cloudflared))
        self.assertEqual(first_digest, slim.derive(self.source, repeat, self.cloudflared))
        v1_manifest, v1_config = self.read_layout(v1)
        v2_manifest, v2_config = self.read_layout(v2)
        self.assertEqual(v2_manifest['layers'][:-1], v1_manifest['layers'][:-1])
        self.assertNotEqual(v2_manifest['layers'][-1], v1_manifest['layers'][-1])
        self.assertFalse(slim.blob(v2, v1_manifest['layers'][-1]['digest']).exists())
        enrollment = slim.verified(v2, v2_manifest['layers'][-1]).read_bytes()
        raw, compressed = probe.layer(probe.V4_FILES, self.cloudflared)
        self.assertEqual(enrollment, compressed)
        v1_config['rootfs']['diff_ids'][-1] = slim.sha(raw)
        v1_config['history'][-1] = {
            'created': '1970-01-01T00:00:00Z',
            'created_by': 'slim v2: enrollment modules from repo + pinned cloudflared',
        }
        self.assertEqual(v2_config, v1_config)
        for path in v2.rglob('*'):
            if path.is_file():
                self.assertEqual(path.read_bytes(), (repeat / path.relative_to(v2)).read_bytes())

    def test_wrong_cloudflared_hash_is_rejected_before_creating_output(self):
        output = self.root / 'wrong-hash'
        with self.assertRaisesRegex(ValueError, 'cloudflared digest mismatch'):
            self.derive_cli(output, '--cloudflared', str(self.cloudflared))
        self.assertFalse(output.exists())

    def test_verify_passes_for_current_modules_and_rejects_a_changed_module(self):
        self.accept_fixture_cloudflared()
        output = self.root / 'current'
        slim.derive(self.source, output, self.cloudflared)
        with redirect_stdout(io.StringIO()) as stdout:
            slim.verify(output)
        self.assertIn('PASS SLIM_VERIFY', stdout.getvalue())

        modules = self.root / 'different-modules'
        modules.mkdir()
        for name in probe.V4_FILES:
            data = (probe.HERE / name).read_bytes()
            if name == 'salad_enrollment_client.py':
                data += b'\n# different module\n'
            (modules / name).write_bytes(data)
        output = self.root / 'different'
        with patch.object(probe, 'HERE', modules):
            slim.derive(self.source, output, self.cloudflared)
        with redirect_stdout(io.StringIO()) as stdout:
            with self.assertRaisesRegex(SystemExit, 'FAIL SLIM_VERIFY'):
                slim.verify(output)
        checks = json.loads(stdout.getvalue())['checks']
        self.assertEqual([name for name, passed in checks.items() if not passed], ['modules_match_repo'])


if __name__ == '__main__':
    unittest.main()
