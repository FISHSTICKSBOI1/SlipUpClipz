"""Derive the slim, enrollment-only Salad pilot image from the pinned v4 OCI layout. Local only: no push.

python -I -B tools/gpu-smoke/derive_salad_enrollment_slim_oci.py --source D:/.../salad-enrollment-v4-oci --output D:/.../salad-enrollment-slim-oci
python -I -B tools/gpu-smoke/derive_salad_enrollment_slim_oci.py --verify D:/.../salad-enrollment-slim-oci

v4 is read, never modified. The slim image keeps, byte-for-byte, the v4 layers the enrollment rehearsal
needs: the Ubuntu base, CA certificates (cloudflared verifies the Cloudflare edge), the NVIDIA ld.so
config (host-injected nvidia-smi for the preflight inventory), the non-root qwen user (10001:10001) and
the v4 enrollment layer (5 reviewed modules + pinned cloudflared). One new layer is filtered from the v4
runtime layer: the bundled CPython and the venv's interpreter links and pyvenv.cfg, with original tar
headers. Excluded: site-packages (PyTorch, CUDA wheels), CUDA libraries, model weights, the Qwen worker.
The config (entrypoint, user, env, working directory) is unchanged apart from rootfs and history, so the
step 4 command `/opt/qwen/venv/bin/python -B /opt/qwen/salad_enrollment_rehearsal.py` runs unmodified.
Pass --cloudflared PATH to replace the v4 enrollment layer with the current repo modules and the
pinned cloudflared binary. Re-running with the same inputs gives the same manifest digest.
"""

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile

SOURCE_MANIFEST = 'sha256:87da91feecbf7d7ccd011a4c6991d3629a28c7af52517a600f55e4fcab50c4a7'
KEEP = (  # (v4 layer index, digest), in order
    (0, 'sha256:afad30e59d72d5c8df4023014c983e457f21818971775c4224163595ec20b69f'),   # Ubuntu base
    (1, 'sha256:bd06d3ff253296357a1a441787d5026e6f69aadadf9296fd6ae3fc3b11fd1cbc'),   # ca-certificates
    (3, 'sha256:95c4042ee7b43d473bcc80f264a4d7c6e8634d18cb2e3dba58277b7b5645840f'),   # nvidia ld.so.conf
    (14, 'sha256:fe17a1d873b42c58284ea43aceeeadd73f50bd3feeaaee3c95449b20fc27269a'),  # qwen user 10001
)
RUNTIME = (11, 'sha256:0f9956c778baafc31bc85e6c135e5305649e0163b36212bcd9c18ad6efd1376a')
ENROLLMENT = (19, 'sha256:5789626fd7b56905e86a17582768d6bfeec898ddc44d972a3435e52d9535d5cd')
RUNTIME_PATHS = frozenset((
    'opt', 'opt/qwen', 'opt/qwen/python', 'opt/qwen/venv', 'opt/qwen/venv/bin', 'opt/qwen/venv/include',
    'opt/qwen/venv/lib', 'opt/qwen/venv/lib/python3.11', 'opt/qwen/venv/lib/python3.11/site-packages',
    'opt/qwen/venv/lib64', 'opt/qwen/venv/pyvenv.cfg', 'opt/qwen/venv/bin/python',
    'opt/qwen/venv/bin/python3', 'opt/qwen/venv/bin/python3.11',
))
CLOUDFLARED_SHA256 = '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf'
MODULES = ('salad_host_preflight.py', 'salad_identity_probe.py', 'salad_enrollment_key.py',
           'salad_enrollment_client.py', 'salad_enrollment_rehearsal.py')
MEDIA = 'application/vnd.oci.image.'
HERE = Path(__file__).resolve().parent


def sha(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def blob(root, digest):
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest):
        raise ValueError('unexpected digest')
    return root / 'blobs' / 'sha256' / digest[7:]


def verified(root, descriptor):
    path = blob(root, descriptor['digest'])
    if path.is_symlink() or path.stat().st_size != descriptor['size']:
        raise ValueError('unexpected blob size')
    h = hashlib.sha256()
    with path.open('rb') as data:
        for chunk in iter(lambda: data.read(1 << 20), b''):
            h.update(chunk)
    if 'sha256:' + h.hexdigest() != descriptor['digest']:
        raise ValueError('blob digest mismatch')
    return path


def runtime_member(name):
    return name in RUNTIME_PATHS or name.startswith('opt/qwen/python/')


def runtime_layer(path):
    """Filter the v4 runtime layer, keeping original headers; deterministic gzip (mtime 0)."""
    raw = io.BytesIO()
    kept = 0
    with tarfile.open(path, 'r|gz') as source, \
            tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as out:
        for info in source:
            if not runtime_member(info.name):
                continue
            if info.name.startswith('opt/qwen/venv/lib/python3.11/site-packages/'):
                raise ValueError('site-packages content')
            out.addfile(info, source.extractfile(info) if info.isfile() else None)
            kept += 1
    if not kept:
        raise ValueError('empty runtime layer')
    tar_bytes = raw.getvalue()
    gz = io.BytesIO()
    with gzip.GzipFile(fileobj=gz, mode='wb', mtime=0, compresslevel=9) as out:
        out.write(tar_bytes)
    return tar_bytes, gz.getvalue()


def derive(source, output, cloudflared=None):
    if output.exists():
        raise SystemExit('output exists; choose a new directory (never overwrite a layout)')
    index = json.loads((source / 'index.json').read_text())
    descriptor, = index['manifests']
    if descriptor['digest'] != SOURCE_MANIFEST:
        raise SystemExit('source manifest is not the pinned v4 image')
    manifest = json.loads(verified(source, descriptor).read_bytes())
    config = json.loads(verified(source, manifest['config']).read_bytes())
    history = [h for h in config['history'] if not h.get('empty_layer')]
    diff_ids = config['rootfs']['diff_ids']
    if len(history) != len(manifest['layers']) or len(diff_ids) != len(manifest['layers']):
        raise SystemExit('unexpected v4 history')
    for index_, digest in KEEP + (RUNTIME, ENROLLMENT):
        if manifest['layers'][index_]['digest'] != digest:
            raise SystemExit('unexpected v4 layer order')

    tar_bytes, gz_bytes = runtime_layer(verified(source, manifest['layers'][RUNTIME[0]]))
    runtime = {'mediaType': MEDIA + 'layer.v1.tar+gzip', 'digest': sha(gz_bytes), 'size': len(gz_bytes)}
    generated_blobs = [gz_bytes]
    reused_layers, new_diff_ids, new_history = [], [], []
    for index_, _ in KEEP:
        reused_layers.append(manifest['layers'][index_])
        new_diff_ids.append(diff_ids[index_])
        new_history.append(history[index_])
    layers = [*reused_layers, runtime]
    new_diff_ids.append(sha(tar_bytes))
    new_history.append({'created': '1970-01-01T00:00:00Z', 'created_by':
                        'slim: CPython and venv interpreter links from v4 runtime layer ' + RUNTIME[1][7:19] +
                        ' (site-packages, PyTorch and CUDA wheels excluded)'})
    if cloudflared is None:
        enrollment = manifest['layers'][ENROLLMENT[0]]
        reused_layers.append(enrollment)
        new_diff_ids.append(diff_ids[ENROLLMENT[0]])
        new_history.append(history[ENROLLMENT[0]])
    else:
        from derive_salad_probe_oci import V4_FILES, layer

        enrollment_tar, enrollment_gz = layer(V4_FILES, cloudflared)
        enrollment = {'mediaType': MEDIA + 'layer.v1.tar+gzip',
                      'digest': sha(enrollment_gz), 'size': len(enrollment_gz)}
        generated_blobs.append(enrollment_gz)
        new_diff_ids.append(sha(enrollment_tar))
        new_history.append({'created': '1970-01-01T00:00:00Z',
                            'created_by': 'slim v2: enrollment modules from repo + pinned cloudflared'})
    layers.append(enrollment)
    config['rootfs']['diff_ids'] = new_diff_ids
    config['history'] = new_history
    config_bytes = json.dumps(config, sort_keys=True, separators=(',', ':')).encode()
    manifest['config'] = {'mediaType': MEDIA + 'config.v1+json', 'digest': sha(config_bytes), 'size': len(config_bytes)}
    manifest['layers'] = layers
    out_manifest = json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()

    blobs = output / 'blobs' / 'sha256'
    output.mkdir(parents=True)
    blobs.mkdir(parents=True)
    for item in reused_layers:
        source_path = verified(source, item)
        try:
            os.link(source_path, blob(output, item['digest']))
        except OSError:
            shutil.copyfile(source_path, blob(output, item['digest']))
    for data in (*generated_blobs, config_bytes, out_manifest):
        blob(output, sha(data)).write_bytes(data)
    (output / 'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
    (output / 'index.json').write_text(json.dumps({'schemaVersion': 2, 'manifests': [{
        'mediaType': MEDIA + 'manifest.v1+json', 'digest': sha(out_manifest), 'size': len(out_manifest),
        'platform': {'architecture': 'amd64', 'os': 'linux'},
        'annotations': {'org.opencontainers.image.ref.name': 'salad-enrollment-slim'}}]}, separators=(',', ':')))
    return sha(out_manifest)


def verify(root):
    """Re-verify every blob and check the slim image's merged file tree."""
    index = json.loads((root / 'index.json').read_text())
    descriptor, = index['manifests']
    manifest = json.loads(verified(root, descriptor).read_bytes())
    config = json.loads(verified(root, manifest['config']).read_bytes())
    files = {}
    for layer in manifest['layers']:
        with tarfile.open(verified(root, layer), 'r|gz') as tar:
            for info in tar:
                name = PurePosixPath(info.name)
                if '.wh.' in info.name or name.is_absolute() or '..' in name.parts:
                    raise ValueError('whiteout or unsafe path')
                data = tar.extractfile(info).read() if info.isfile() and info.name.startswith('opt/qwen/') else None
                files[info.name] = (info, data)
    c = config['config']
    checks = {
        'user_10001': c.get('User') == '10001:10001',
        'entrypoint_unchanged': c.get('Entrypoint') == ['/opt/qwen/venv/bin/python', '-B', '/opt/qwen/salad_host_preflight.py'],
        'interpreter_links': files['opt/qwen/venv/bin/python'][0].linkname == 'python3.11' and
            files['opt/qwen/venv/bin/python3.11'][0].linkname == '/opt/qwen/python/python/bin/python3.11' and
            'opt/qwen/python/python/bin/python3.11' in files,
        # The bundled CPython links _ssl statically (no lib-dynload/_ssl*); importing ssl is checked on Linux.
        'stdlib_ssl': 'opt/qwen/python/python/lib/python3.11/ssl.py' in files,
        'site_packages_empty': not any(n.startswith('opt/qwen/venv/lib/python3.11/site-packages/') for n in files),
        'no_torch_cuda_model_worker': not any(re.search(r'(^|/)(torch|nvidia|model|triton)(/|$)|libcu|worker\.py$', n)
                                              for n in files if n.startswith(('opt/', 'usr/'))),
        'modules_match_repo': all(files['opt/qwen/' + m][1] == (HERE / m).read_bytes() and
                                  files['opt/qwen/' + m][0].mode == 0o644 and files['opt/qwen/' + m][0].uid == 0
                                  for m in MODULES),
        'cloudflared_pinned': hashlib.sha256(files['opt/qwen/bin/cloudflared'][1]).hexdigest() == CLOUDFLARED_SHA256 and
            files['opt/qwen/bin/cloudflared'][0].mode == 0o755 and files['opt/qwen/bin/cloudflared'][0].uid == 0,
        'ca_certificates': 'etc/ssl/certs/ca-certificates.crt' in files or any(
            n.startswith('usr/share/ca-certificates/') for n in files),
        'shell_and_sleep': 'bin/sh' in files or 'usr/bin/sh' in files,
        'qwen_user_entry': 'etc/passwd' in files,
    }
    size = sum(item['size'] for item in manifest['layers']) + manifest['config']['size'] + descriptor['size']
    print(json.dumps({'manifest': descriptor['digest'], 'layers': len(manifest['layers']),
                      'compressed_bytes': size, 'checks': checks}))
    if not all(checks.values()):
        raise SystemExit('FAIL SLIM_VERIFY')
    print('PASS SLIM_VERIFY')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--verify', type=Path)
    parser.add_argument('--cloudflared', type=Path,
                        help='derive slim v2 with current enrollment modules and pinned cloudflared-linux-amd64')
    args = parser.parse_args()
    if args.verify:
        if args.cloudflared is not None:
            parser.error('--cloudflared requires derive mode (--source and --output)')
        verify(args.verify)
    elif args.source and args.output:
        print(json.dumps({'manifest': derive(args.source, args.output, args.cloudflared)}))
    else:
        parser.error('--source and --output, or --verify')


if __name__ == '__main__':
    # The documented -I invocation omits the script directory from sys.path.
    sys.path.insert(0, str(HERE))
    main()
