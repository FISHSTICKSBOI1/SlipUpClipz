"""Append the reviewed Salad probe files to the pinned local probe OCI layout. Local only: no push.

python tools/gpu-smoke/derive_salad_probe_oci.py --source D:/.../salad-host-preflight-oci --output D:/.../salad-identity-probe-oci

The source layout is verified blob-by-blob against its pinned manifest digest. Base blobs are hard-linked
(same volume) or copied. One deterministic layer (mtime 0, root:root, 0644) adds
/opt/qwen/salad_host_preflight.py and /opt/qwen/salad_identity_probe.py; entrypoint, user and
working directory are unchanged.
"""

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import tarfile

SOURCE_MANIFEST = 'sha256:0d49ea5f9a854a0be11cb977e0690a534b32de649629f27e0a437fc0d584e1c7'
HERE = Path(__file__).resolve().parent
FILES = ('salad_host_preflight.py', 'salad_identity_probe.py')
MEDIA = 'application/vnd.oci.image.'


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


def layer():
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as tar:
        for name in FILES:
            data = (HERE / name).read_bytes()
            info = tarfile.TarInfo('opt/qwen/' + name)
            info.size, info.mode, info.mtime = len(data), 0o644, 0
            info.uid = info.gid = 0
            info.uname = info.gname = ''
            tar.addfile(info, io.BytesIO(data))
    tar_bytes = raw.getvalue()
    gz = io.BytesIO()
    with gzip.GzipFile(fileobj=gz, mode='wb', mtime=0, compresslevel=9) as out:
        out.write(tar_bytes)
    return tar_bytes, gz.getvalue()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        raise SystemExit('output exists; choose a new directory (never overwrite a layout)')

    index = json.loads((args.source / 'index.json').read_text())
    descriptor, = index['manifests']
    if descriptor['digest'] != SOURCE_MANIFEST:
        raise SystemExit('source manifest is not the pinned probe image')
    manifest_bytes = verified(args.source, descriptor).read_bytes()
    manifest = json.loads(manifest_bytes)
    config = json.loads(verified(args.source, manifest['config']).read_bytes())
    layers = [verified(args.source, item) for item in manifest['layers']]

    tar_bytes, gz_bytes = layer()
    new_layer = {'mediaType': MEDIA + 'layer.v1.tar+gzip', 'digest': sha(gz_bytes), 'size': len(gz_bytes)}
    config['rootfs']['diff_ids'].append(sha(tar_bytes))
    config['history'].append({'created': '1970-01-01T00:00:00Z',
                              'created_by': 'COPY --chown=0:0 --chmod=0644 ' + ' '.join(FILES) + ' /opt/qwen/'})
    config_bytes = json.dumps(config, sort_keys=True, separators=(',', ':')).encode()
    manifest['config'] = {'mediaType': MEDIA + 'config.v1+json', 'digest': sha(config_bytes), 'size': len(config_bytes)}
    manifest['layers'] = manifest['layers'] + [new_layer]
    out_manifest = json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()

    blobs = args.output / 'blobs' / 'sha256'
    blobs.mkdir(parents=True)
    for item, path in zip(manifest['layers'][:-1], layers):
        target = blob(args.output, item['digest'])
        try:
            os.link(path, target)
        except OSError:
            shutil.copyfile(path, target)
    for data in (gz_bytes, config_bytes, out_manifest):
        blob(args.output, sha(data)).write_bytes(data)
    (args.output / 'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
    (args.output / 'index.json').write_text(json.dumps({'schemaVersion': 2, 'manifests': [{
        'mediaType': MEDIA + 'manifest.v1+json', 'digest': sha(out_manifest), 'size': len(out_manifest),
        'platform': {'architecture': 'amd64', 'os': 'linux'},
        'annotations': {'org.opencontainers.image.ref.name': 'salad-identity-probe'}}]}, separators=(',', ':')))
    print(json.dumps({'manifest': sha(out_manifest), 'config': manifest['config']['digest'],
                      'new_layer': new_layer['digest'], 'new_layer_size': new_layer['size'],
                      'entrypoint': config['config'].get('Entrypoint'), 'user': config['config'].get('User')}))


if __name__ == '__main__':
    main()
