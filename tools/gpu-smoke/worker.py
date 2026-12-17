"""One supervised inference with approved local files and no listening socket."""
import argparse
import hashlib
import json
import os
import platform
import re
import sys
import time
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
REFERENCE_TEXT = "The little paper boat sailed across the quiet pond."
PROMPT = "The lantern is ready."
SAMPLING = {
    "do_sample": True, "top_k": 50, "top_p": 1.0, "repetition_penalty": 1.05,
    "subtalker_dosample": True, "subtalker_top_k": 50, "subtalker_top_p": 1.0,
    "max_new_tokens": 2048,
}
NETWORK_EVENTS = frozenset({
    "socket.bind", "socket.connect", "socket.getaddrinfo", "socket.gethostbyname",
    "socket.gethostbyaddr", "socket.getnameinfo", "socket.sendto",
})


def deny_python_network(event, _args):
    if event in NETWORK_EVENTS:
        raise PermissionError("smoke_worker_network_denied")


def verify_pilot_reference(path, digest):
    manifest = json.loads((HERE / "reference.manifest.json").read_text(encoding="utf-8"))
    if digest != manifest["sha256"] or manifest["transcript"] != REFERENCE_TEXT:
        raise ValueError("reference_not_pinned")
    verify_reference(path, digest)


def sha256(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def verify_model(root):
    manifest = json.loads((HERE / "model-manifest.json").read_text(encoding="utf-8"))
    expected = {item["path"] for item in manifest["files"]}
    actual = set()
    for path in root.rglob("*"):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError("model_file_type")
        if path.is_file():
            actual.add(path.relative_to(root).as_posix())
    if actual != expected:
        raise ValueError("model_file_set")
    for item in manifest["files"]:
        path = root / item["path"]
        if path.stat().st_size != item["bytes"] or sha256(path) != item["sha256"]:
            raise ValueError("model_integrity")
    return manifest["revision"]


def verify_reference(path, expected):
    if not re.fullmatch("[0-9a-f]{64}", expected) or not path.is_file() or path.is_symlink():
        raise ValueError("reference_identity")
    if path.stat().st_size > 1024 * 1024 or sha256(path) != expected:
        raise ValueError("reference_integrity")
    with wave.open(str(path), "rb") as wav:
        frames = wav.getnframes()
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 24000):
            raise ValueError("reference_format")
        if not 19200 <= frames <= 168000:
            raise ValueError("reference_duration")
        pcm = wav.readframes(frames)
        if len(pcm) != 2 * frames or not any(pcm):
            raise ValueError("reference_pcm")


def generate(model_path, reference, output, *, salad_step5=False):
    import resource
    import numpy as np
    import soundfile as sf
    import torch
    if salad_step5:
        sys.path.insert(0, str(HERE))
    from generation_guard import unusable_reason
    from qwen_tts import Qwen3TTSModel

    gpu = "RTX 3090" if salad_step5 else "RTX 4090"
    if torch.cuda.device_count() != 1 or gpu not in torch.cuda.get_device_name(0):
        raise ValueError("gpu_identity")
    if not torch.cuda.is_bf16_supported():
        raise ValueError("gpu_dtype")
    torch.cuda.reset_peak_memory_stats()
    started = time.perf_counter()
    model = Qwen3TTSModel.from_pretrained(
        str(model_path), device_map="cuda:0", dtype=torch.bfloat16,
        attn_implementation="sdpa", local_files_only=True, use_safetensors=True,
    )
    torch.cuda.synchronize()
    load_seconds = time.perf_counter() - started
    defaults = getattr(model, "generate_defaults", None)
    defaults = defaults if isinstance(defaults, dict) else {}
    sampling = {key: defaults[key] if defaults.get(key) is not None else fallback
                for key, fallback in SAMPLING.items()}
    if salad_step5:
        sampling = SAMPLING.copy()
    started = time.perf_counter()
    wavs, rate = model.generate_voice_clone(
        text=PROMPT, language="English", ref_audio=str(reference),
        ref_text=REFERENCE_TEXT, x_vector_only_mode=False,
        temperature=1.05, subtalker_temperature=1.05, **sampling,
    )
    torch.cuda.synchronize()
    inference_seconds = time.perf_counter() - started
    if len(wavs) != 1 or rate != 24000:
        raise ValueError("output_format")
    audio = np.asarray(wavs[0])
    if (audio.ndim != 1 or not 7200 <= audio.size <= 288000
            or not np.isfinite(audio).all() or unusable_reason(audio, rate, PROMPT)):
        raise ValueError("output_quality")
    path = output / "output.wav"
    sf.write(str(path), audio, rate, subtype="PCM_16")
    with wave.open(str(path), "rb") as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getnframes()) != (1, 2, 24000, audio.size):
            raise ValueError("encoded_output_format")
    return {
        "model_load_seconds": load_seconds, "inference_seconds": inference_seconds,
        "peak_cuda_allocated_bytes": torch.cuda.max_memory_allocated(),
        "peak_cuda_reserved_bytes": torch.cuda.max_memory_reserved(),
        "peak_process_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        "output_seconds": audio.size / rate, "output_sha256": sha256(path),
        "torch": torch.__version__, "cuda": torch.version.cuda,
        "sampling": {**sampling, "temperature": 1.05, "subtalker_temperature": 1.05},
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["verify", "run-once"])
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--reference-sha256")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--salad-step5", action="store_true")
    args = parser.parse_args()
    stage = "model_integrity"
    try:
        revision = verify_model(args.model)
        stage = "reference"
        if args.mode == "run-once" or args.reference is not None or args.reference_sha256 is not None:
            if args.reference is None or args.reference_sha256 is None:
                raise ValueError("missing_reference_arguments")
            verify_pilot_reference(args.reference, args.reference_sha256)
        if args.mode == "verify":
            print(json.dumps({"status": "model_verified", "revision": revision,
                              "reference_verified": args.reference is not None}))
            return 0
        stage = "environment"
        if sys.platform != "linux" or platform.machine() != "x86_64" or sys.version_info[:3] != (3, 11, 16):
            raise ValueError("linux_x86_64_required")
        if None in (args.reference, args.reference_sha256, args.output):
            raise ValueError("missing_arguments")
        os.umask(0o077)
        stage = "run_directory"
        args.output.mkdir(mode=0o700, exist_ok=False)
        stage = "generation"
        import resource
        os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
        sys.addaudithook(deny_python_network)
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        resource.setrlimit(resource.RLIMIT_FSIZE, (12 * 1024 * 1024,) * 2)
        print(json.dumps({"status": "started", "pid": os.getpid(), "revision": revision}), flush=True)
        report = generate(args.model, args.reference, args.output, salad_step5=args.salad_step5)
        print(json.dumps({"status": "generated", "revision": revision, **report}))
        return 0
    except Exception:
        print(json.dumps({"status": "failed", "stage": stage}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
