"""Offline derivation of the Step 5 image from the pinned v4 OCI layout.

python -I -B tools/gpu-smoke/derive_salad_step5_oci.py --source V4_LAYOUT --output NEW_LAYOUT
python -I -B tools/gpu-smoke/derive_salad_step5_oci.py --verify NEW_LAYOUT
"""

import argparse
import gzip
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile

HERE = Path(__file__).resolve().parent
if __name__ == '__main__':
    # Isolated Python omits the script directory from the import path.
    sys.path.insert(0, str(HERE))

from derive_salad_enrollment_slim_oci import CLOUDFLARED_SHA256, MEDIA, MODULES as ENROLLMENT_MODULES
from derive_salad_enrollment_slim_oci import SOURCE_MANIFEST, blob, sha, verified

SOURCE_LAYER_COUNT = 20
ENTRYPOINT = ['/opt/qwen/venv/bin/python', '-B', '/opt/qwen/salad_host_preflight.py']
HISTORY = {'created': '1970-01-01T00:00:00Z', 'created_by': 'Step 5 enrollment and job modules'}
QWEN = 'opt/qwen/'
CLOUDFLARED = QWEN + 'bin/cloudflared'
TORCH = QWEN + 'venv/lib/python3.11/site-packages/torch/__init__.py'
INHERITED = (CLOUDFLARED, TORCH, QWEN + 'model', QWEN + 'model-manifest.json',
             QWEN + 'reference.manifest.json', QWEN + 'reference.espeak-ng.wav')


def json_bytes(value):
    # v4 used the same canonical serialization, allowing standalone verification against its pin.
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def descriptor(data, media_type):
    return {'mediaType': MEDIA + media_type, 'digest': sha(data), 'size': len(data)}


def read_image(root):
    if json.loads((root / 'oci-layout').read_bytes()) != {'imageLayoutVersion': '1.0.0'}:
        raise ValueError('OCI layout version mismatch')
    index = json.loads((root / 'index.json').read_bytes())
    item, = index['manifests']
    manifest = json.loads(verified(root, item).read_bytes())
    config = json.loads(verified(root, manifest['config']).read_bytes())
    return item, manifest, config


def pinned_base(manifest, config):
    if (len(manifest['layers']) != SOURCE_LAYER_COUNT or
            len(config['rootfs']['diff_ids']) != SOURCE_LAYER_COUNT or
            sum(not h.get('empty_layer') for h in config['history']) != SOURCE_LAYER_COUNT):
        raise ValueError('unexpected v4 layer or history count')
    base = {**manifest, 'config': descriptor(json_bytes(config), 'config.v1+json')}
    if sha(json_bytes(base)) != SOURCE_MANIFEST:
        raise ValueError('base manifest or config differs from pinned v4')


def repo_files():
    modules = {QWEN + name: (HERE / name).read_bytes()
               for name in (*ENROLLMENT_MODULES, 'salad_step5_job.py', 'worker.py')}
    modules[QWEN + 'generation_guard.py'] = (HERE.parents[1] / 'ai' / 'generation_guard.py').read_bytes()
    return modules


def module_tar(modules):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as archive:
        for name, data in sorted(modules.items()):
            info = tarfile.TarInfo(name)  # Defaults to numeric root:root and mtime zero.
            info.mode = 0o644
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return raw.getvalue()


def merged_files(paths, modules=()):
    """Read the tracked paths and their ancestors without extracting the model or runtime."""
    tracked = {str(path) for name in (*INHERITED, *modules)
               for path in (PurePosixPath(name), *PurePosixPath(name).parents)}
    tree = {}
    for path in paths:
        entries = {}
        removals = []
        with tarfile.open(path, 'r|gz', bufsize=1 << 20) as archive:
            for info in archive:
                member = PurePosixPath(info.name)
                if member.is_absolute() or '..' in member.parts:
                    raise ValueError('unsafe tar path')
                name = str(member)
                if member.name == '.wh..wh..opq':
                    removals.append((member.parent, False))
                elif member.name.startswith('.wh.'):
                    removals.append((member.parent / member.name[4:], True))
                elif name in tracked:
                    digest = sha(archive.extractfile(info).read()) if info.isfile() and (
                        name == CLOUDFLARED or name in modules) else None
                    entries[name] = (info, digest)
        # OCI whiteouts affect lower layers only, regardless of their order in the tar.
        for target, remove_self in removals:
            for name in list(tree):
                member = PurePosixPath(name)
                if target in member.parents or (remove_self and target == member):
                    del tree[name]
        for name, entry in entries.items():
            if not entry[0].isdir():
                for child in list(tree):
                    if child.startswith(name + '/'):
                        del tree[child]
            tree[name] = entry
    return {name: entry for name, entry in tree.items()
            if all(tree[str(parent)][0].isdir() for parent in PurePosixPath(name).parents
                   if str(parent) in tree)}


def root_file(tree, name, mode, digest):
    if name not in tree:
        return False
    info, actual = tree[name]
    return info.isfile() and (info.uid, info.gid, info.mode, actual) == (0, 0, mode, digest)


def inherited_checks(tree, config):
    def present(name, *, directory=False):
        return name in tree and (tree[name][0].isdir() if directory else tree[name][0].isfile())

    return {
        'user_10001': config['config'].get('User') == '10001:10001',
        'entrypoint_unchanged': config['config'].get('Entrypoint') == ENTRYPOINT,
        'cloudflared_pinned': root_file(tree, CLOUDFLARED, 0o755, 'sha256:' + CLOUDFLARED_SHA256),
        'model_present': present(QWEN + 'model', directory=True),
        'model_manifest_present': present(QWEN + 'model-manifest.json'),
        'torch_present': present(TORCH),
        'reference_manifest_present': present(QWEN + 'reference.manifest.json'),
        'espeak_reference_present': present(QWEN + 'reference.espeak-ng.wav'),
    }


def layer_paths(root, manifest):
    for item in manifest['layers']:
        if item['mediaType'] != MEDIA + 'layer.v1.tar+gzip':
            raise ValueError('unexpected layer media type')
        yield verified(root, item)


def derive(source, output):
    if os.path.lexists(output):
        raise FileExistsError('output exists; choose a new directory')
    if output.resolve().is_relative_to(source.resolve()):
        raise ValueError('output must be outside the source layout')
    item, manifest, config = read_image(source)
    if item['digest'] != SOURCE_MANIFEST:
        raise ValueError('source manifest is not pinned v4')
    pinned_base(manifest, config)
    paths = list(layer_paths(source, manifest))
    checks = inherited_checks(merged_files(paths), config)
    if not all(checks.values()):
        raise ValueError('v4 checks failed: ' + ', '.join(key for key, ok in checks.items() if not ok))

    raw = module_tar(repo_files())
    gz = io.BytesIO()
    with gzip.GzipFile(filename='', fileobj=gz, mode='wb', mtime=0, compresslevel=9) as archive:
        archive.write(raw)
    layer = gz.getvalue()
    config['rootfs']['diff_ids'].append(sha(raw))
    config['history'].append(HISTORY)
    config_bytes = json_bytes(config)
    manifest['config'] = descriptor(config_bytes, 'config.v1+json')
    manifest['layers'].append(descriptor(layer, 'layer.v1.tar+gzip'))
    manifest_bytes = json_bytes(manifest)
    result = descriptor(manifest_bytes, 'manifest.v1+json')

    output.mkdir(parents=True)  # Atomic refusal if the destination was created during the scan.
    (output / 'blobs' / 'sha256').mkdir(parents=True)
    for path, item in zip(paths, manifest['layers']):
        dest = blob(output, item['digest'])
        if dest.exists():  # Multiple layers can share a descriptor.
            continue
        try:
            os.link(path, dest)
        except OSError:
            shutil.copyfile(path, dest)
            verified(output, item)
    for data in (layer, config_bytes, manifest_bytes):
        with blob(output, sha(data)).open('xb') as out:
            out.write(data)
    (output / 'oci-layout').write_bytes(b'{"imageLayoutVersion":"1.0.0"}')
    (output / 'index.json').write_bytes(json_bytes({'schemaVersion': 2, 'manifests': [{
        **result, 'platform': {'architecture': 'amd64', 'os': 'linux'},
        'annotations': {'org.opencontainers.image.ref.name': 'salad-step5'},
    }]}))
    return result['digest']


def verify(root):
    item, manifest, config = read_image(root)
    if (len(manifest['layers']) != SOURCE_LAYER_COUNT + 1 or
            not config['history'] or config['history'][-1] != HISTORY):
        raise ValueError('expected pinned v4 plus one Step 5 layer')
    base_config = {**config, 'history': config['history'][:-1],
                   'rootfs': {**config['rootfs'], 'diff_ids': config['rootfs']['diff_ids'][:-1]}}
    pinned_base({**manifest, 'layers': manifest['layers'][:-1]}, base_config)
    paths = list(layer_paths(root, manifest))
    expected_blobs = {path.name for path in paths} | {item['digest'][7:], manifest['config']['digest'][7:]}
    if {path.name for path in (root / 'blobs' / 'sha256').iterdir()} != expected_blobs:
        raise ValueError('unexpected layout blobs')
    modules = repo_files()
    expected_tar = module_tar(modules)
    with paths[-1].open('rb') as top:
        header = top.read(10)
        top.seek(0)
        with gzip.GzipFile(fileobj=top) as archive:
            canonical = archive.read(len(expected_tar) + 1) == expected_tar
    # Exact tar equality proves the top layer contains only repo modules and no whiteouts.
    # Together with the v4 pin, it also proves that all inherited assets are unchanged.
    if not canonical or header[4:8] != bytes(4) or config['rootfs']['diff_ids'][-1] != sha(expected_tar):
        raise ValueError('top layer differs from deterministic repo modules (no whiteouts allowed)')
    tree = merged_files(paths, modules)
    checks = {
        'blobs_verified': True,
        'pinned_v4_layers_and_config': True,
        'no_new_whiteouts': True,
        'modules_match_repo': all(root_file(tree, name, 0o644, sha(data)) for name, data in modules.items()),
        **inherited_checks(tree, config),
    }
    return {'manifest': item['digest'], 'layers': len(paths), 'checks': checks}


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--verify', type=Path)
    args = parser.parse_args(argv)
    if not ((args.verify and not (args.source or args.output)) or
            (args.source and args.output and not args.verify)):
        parser.error('use --source and --output, or --verify')
    mode = 'VERIFY' if args.verify else 'DERIVE'
    try:
        summary = verify(args.verify) if args.verify else {'manifest': derive(args.source, args.output)}
        passed = all(summary.get('checks', {}).values())
    except (OSError, ValueError, KeyError, TypeError, IndexError, EOFError, tarfile.TarError) as error:
        summary, passed = {'error': str(error)}, False
    print(json.dumps(summary, sort_keys=True))
    print(f'{"PASS" if passed else "FAIL"} STEP5_{mode}')
    return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(main())
