"""Populate a new Docker build context from the reviewed local artifacts."""
import argparse
import json
from pathlib import Path
import shutil
import tarfile

from runpod_smoke import BUNDLE, BUNDLE_HASH, HERE, file_set, require, sha256

RUNTIME = ("cpython-linux.tar.gz", "requirements.linux-x86_64.lock")
SOURCE = ("model-manifest.json", "worker.py", "image_worker.py")


def allowed_runtime_file(name):
    return name in RUNTIME or (name.startswith("host-wheelhouse/")
        and name.count("/") == 1 and name.endswith(".whl") and "\\" not in name)


def extract_files(archive, members, root):
    for member in members:
        name = Path(member.name)
        require(member.isfile() and not name.anchor and not any(part in (".", "..") for part in name.parts)
                and ":" not in member.name and "\\" not in member.name, "Unsafe staged artifact path")
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with archive.extractfile(member) as source, target.open("xb") as destination:
            shutil.copyfileobj(source, destination)


def stage(artifacts, context):
    bundle = artifacts / BUNDLE
    model = artifacts / "qwen-model.tar"
    require(sha256(bundle) == BUNDLE_HASH, "Linux bundle checksum mismatch")
    revision = file_set(model)
    context.mkdir()
    with tarfile.open(bundle, "r:") as archive:
        selected = [member for member in archive if allowed_runtime_file(member.name)]
        names = {item.name for item in selected}
        require(len(names) == len(selected) and set(RUNTIME) < names
                and all(member.isfile() for member in selected), "Invalid runtime bundle layout")
        extract_files(archive, selected, context)
    patch_sources = HERE.parent.parent / "ai"
    for name in SOURCE:
        shutil.copyfile(HERE / name, context / name)
    shutil.copyfile(patch_sources / "generation_guard.py", context / "generation_guard.py")
    shutil.copyfile(HERE / "worker-image.Dockerfile", context / "Dockerfile")
    (context / ".dockerignore").write_text(
        "**\n!Dockerfile\n!cpython-linux.tar.gz\n!requirements.linux-x86_64.lock\n!runtime.sha256\n"
        "!host-wheelhouse/\n!host-wheelhouse/*.whl\n!model/\n!model/**\n"
        "!model-manifest.json\n!generation_guard.py\n!worker.py\n!image_worker.py\n",
        encoding="utf-8", newline="\n")
    expected = {item["path"] for item in json.loads((HERE / "model-manifest.json").read_text())["files"]}
    with tarfile.open(model, "r:") as archive:
        members = archive.getmembers()
        require(len(members) == len(expected) and {m.name for m in members} == expected, "Unexpected model files")
        extract_files(archive, members, context / "model")
    from worker import verify_model
    require(verify_model(context / "model") == revision, "Staged model checksum mismatch")
    (context / "runtime.sha256").write_text(
        "".join(f"{sha256(context / name)}  {name}\n" for name in RUNTIME), encoding="ascii")
    print(json.dumps({"modelRevision": revision, "files": sum(p.is_file() for p in context.rglob("*"))}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifacts", type=Path)
    parser.add_argument("context", type=Path)
    args = parser.parse_args()
    stage(args.artifacts, args.context)
