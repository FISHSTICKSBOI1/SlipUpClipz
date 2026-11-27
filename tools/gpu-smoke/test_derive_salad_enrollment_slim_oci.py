import gzip
import io
import tarfile
import tempfile
import unittest
from pathlib import Path

import derive_salad_enrollment_slim_oci as slim
import push_oci_layout


def layer(names):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w') as tar:
        for name in names:
            info = tarfile.TarInfo(name)
            data = b'x'
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return gzip.compress(raw.getvalue())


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


if __name__ == '__main__':
    unittest.main()
