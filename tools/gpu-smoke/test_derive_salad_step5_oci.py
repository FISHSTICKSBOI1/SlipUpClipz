import gzip
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import derive_salad_step5_oci as step5


def pack(entries):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as archive:
        for name, data, mode in entries:
            info = tarfile.TarInfo(name)
            info.mode = mode
            if data is None:
                info.type = tarfile.DIRTYPE
                archive.addfile(info)
            else:
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
    return raw.getvalue()


def store(root, data, media_type):
    item = step5.descriptor(data, media_type)
    step5.blob(root, item['digest']).write_bytes(data)
    return item


def write_image(root, layers, config, manifest):
    (root / 'blobs' / 'sha256').mkdir(parents=True)
    manifest = {**manifest, 'layers': [store(root, gzip.compress(layer, mtime=0), 'layer.v1.tar+gzip')
                                      for layer in layers],
                'config': store(root, step5.json_bytes(config), 'config.v1+json')}
    item = store(root, step5.json_bytes(manifest), 'manifest.v1+json')
    (root / 'index.json').write_bytes(step5.json_bytes({'schemaVersion': 2, 'manifests': [item]}))
    (root / 'oci-layout').write_bytes(b'{"imageLayoutVersion":"1.0.0"}')
    return item['digest']


class Step5OCI(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / 'source'
        self.output = self.root / 'step5'
        self.modules = step5.repo_files()
        cloudflared = patch.object(step5, 'CLOUDFLARED_SHA256', step5.sha(b'pinned cloudflared')[7:])
        cloudflared.start()
        self.addCleanup(cloudflared.stop)

    def fixture(self, *, overlay=()):
        layers = [pack([
            (step5.QWEN + 'model', None, 0o755),
            (step5.QWEN + 'model/weights', b'weights', 0o644),
            (step5.QWEN + 'model-manifest.json', b'{}', 0o644),
            (step5.QWEN + 'reference.manifest.json', b'{}', 0o644),
            (step5.QWEN + 'reference.espeak-ng.wav', b'wav', 0o644),
            (step5.QWEN + 'worker.py', b'old worker', 0o644),
            (step5.CLOUDFLARED, b'pinned cloudflared', 0o755),
            (step5.TORCH, b'torch', 0o644),
        ])]
        layers.extend(pack([(f'tmp/layer-{i}', b'', 0o644)]) for i in range(1, 19))
        layers.append(pack([(step5.QWEN + '.wh.cpython-linux.tar.gz', b'', 0), *overlay]))
        config = {
            'architecture': 'amd64', 'os': 'linux',
            'config': {'User': '10001:10001', 'Entrypoint': step5.ENTRYPOINT,
                       'Env': ['HF_HUB_OFFLINE=1'], 'WorkingDir': '/opt/qwen'},
            'rootfs': {'type': 'layers', 'diff_ids': [step5.sha(layer) for layer in layers]},
            'history': [{'created_by': 'metadata', 'empty_layer': True}] +
                       [{'created_by': str(i)} for i in range(len(layers))],
        }
        manifest = {'schemaVersion': 2, 'mediaType': step5.MEDIA + 'manifest.v1+json'}
        source_pin = write_image(self.source, layers, config, manifest)
        pin = patch.object(step5, 'SOURCE_MANIFEST', source_pin)
        pin.start()
        self.addCleanup(pin.stop)
        return layers, config, manifest

    def write_candidate(self, overlay):
        layers, config, manifest = self.fixture(overlay=overlay)
        top = step5.module_tar(self.modules)
        config['rootfs']['diff_ids'].append(step5.sha(top))
        config['history'].append(step5.HISTORY)
        write_image(self.output, [*layers, top], config, manifest)

    def test_deterministic_and_reuses_every_source_layer(self):
        self.fixture()
        first = step5.derive(self.source, self.output)
        second = self.root / 'other'
        # Exercise copying as well as the default hard-link path.
        with patch.object(step5.os, 'link', side_effect=OSError('cross-device')):
            self.assertEqual(first, step5.derive(self.source, second))
        _, base, base_config = step5.read_image(self.source)
        _, result, config = step5.read_image(self.output)
        self.assertEqual(len(result['layers']), 21)
        self.assertEqual(result['layers'][:-1], base['layers'])
        for item in base['layers']:
            digest = item['digest']
            self.assertEqual(step5.blob(self.source, digest).read_bytes(),
                             step5.blob(self.output, digest).read_bytes())
        config['rootfs']['diff_ids'].pop()
        config['history'].pop()
        self.assertEqual(config, base_config)

    def test_top_layer_has_exact_module_contents_and_metadata(self):
        self.fixture()
        step5.derive(self.source, self.output)
        _, manifest, config = step5.read_image(self.output)
        compressed = step5.verified(self.output, manifest['layers'][-1]).read_bytes()
        self.assertEqual(compressed[4:8], bytes(4))
        raw = gzip.decompress(compressed)
        self.assertEqual(step5.sha(raw), config['rootfs']['diff_ids'][-1])
        with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
            self.assertEqual(archive.getnames(), sorted(self.modules))
            for info in archive:
                self.assertTrue(info.isfile())
                self.assertEqual((info.uid, info.gid, info.mode, info.mtime), (0, 0, 0o644, 0))
                self.assertEqual(archive.extractfile(info).read(), self.modules[info.name])

    def test_verify_cli_passes_for_matching_modules(self):
        self.fixture()
        digest = step5.derive(self.source, self.output)
        report, status = self.verify_cli(0)
        self.assertEqual(report['manifest'], digest)
        self.assertTrue(all(report['checks'].values()))
        self.assertEqual(status, 'PASS STEP5_VERIFY')

    def verify_cli(self, expected):
        text = io.StringIO()
        with redirect_stdout(text):
            self.assertEqual(step5.main(['--verify', str(self.output)]), expected)
        report, status = text.getvalue().splitlines()
        return json.loads(report), status

    def test_verify_fails_for_changed_module(self):
        self.fixture()
        step5.derive(self.source, self.output)
        files = {**self.modules, step5.QWEN + 'worker.py': b'changed worker'}
        with patch.object(step5, 'repo_files', return_value=files):
            report, status = self.verify_cli(1)
        self.assertIn('repo modules', report['error'])
        self.assertEqual(status, 'FAIL STEP5_VERIFY')

    def test_verify_fails_for_missing_model_manifest(self):
        self.write_candidate([(step5.QWEN + '.wh.model-manifest.json', b'', 0)])
        report, status = self.verify_cli(1)
        self.assertFalse(report['checks']['model_manifest_present'])
        self.assertEqual(status, 'FAIL STEP5_VERIFY')

    def test_verify_fails_for_wrong_cloudflared_hash(self):
        self.write_candidate([(step5.CLOUDFLARED, b'wrong cloudflared', 0o755)])
        report, status = self.verify_cli(1)
        self.assertFalse(report['checks']['cloudflared_pinned'])
        self.assertEqual(status, 'FAIL STEP5_VERIFY')

    def test_verify_fails_for_corrupt_blob(self):
        self.fixture()
        step5.derive(self.source, self.output)
        _, manifest, _ = step5.read_image(self.output)
        top = step5.blob(self.output, manifest['layers'][-1]['digest'])
        data = top.read_bytes()
        top.write_bytes(bytes([data[0] ^ 1]) + data[1:])
        report, status = self.verify_cli(1)
        self.assertIn('blob digest mismatch', report['error'])
        self.assertEqual(status, 'FAIL STEP5_VERIFY')

    def test_refuses_existing_output(self):
        self.fixture()
        self.output.mkdir()
        marker = self.output / 'keep'
        marker.write_bytes(b'untouched')
        with self.assertRaisesRegex(FileExistsError, 'output exists'):
            step5.derive(self.source, self.output)
        self.assertEqual(list(self.output.iterdir()), [marker])
        self.assertEqual(marker.read_bytes(), b'untouched')


if __name__ == '__main__':
    unittest.main()
