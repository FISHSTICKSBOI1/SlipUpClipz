"""Network-free inference subprocess for a trusted supervisor.

The supervisor authenticates and authorizes the assignment, supplies bounded
stdio and isolated mounts, and owns cancellation and durable receipt issuance.
"""
import hashlib
import json
from pathlib import Path
import struct
import sys

from worker import HERE, SAMPLING, deny_python_network, verify_model

MODEL = HERE / "model"
REFERENCE = Path("/input/reference.wav")
OUTPUT = Path("/output")
MAX_REQUEST = 4096


def request(raw, reference):
    if len(raw) > MAX_REQUEST:
        raise ValueError("request size")
    payload = json.loads(raw)
    if not isinstance(payload, dict) or set(payload) != {"text", "refText", "referenceSha256"}:
        raise ValueError("request shape")
    for name, limit in (("text", 500), ("refText", 300)):
        value = payload[name]
        if not isinstance(value, str) or not value.strip() or len(value.encode("utf-16-le")) > limit * 2:
            raise ValueError("request text")
    if (not 44 + 38400 <= len(reference) <= 44 + 336000 or len(reference) % 2
            or reference[:4] != b"RIFF" or reference[8:16] != b"WAVEfmt "
            or reference[36:40] != b"data"
            or struct.unpack_from("<I", reference, 4)[0] != len(reference) - 8
            or struct.unpack_from("<IHHIIHH", reference, 16) != (16, 1, 1, 24000, 48000, 2, 16)
            or struct.unpack_from("<I", reference, 40)[0] != len(reference) - 44
            or payload["referenceSha256"] != hashlib.sha256(reference).hexdigest()):
        raise ValueError("reference format or digest")
    return payload


def emit(status, **fields):
    print(json.dumps({"status": status, **fields}), flush=True)


def main():
    sys.addaudithook(deny_python_network)
    try:
        import numpy as np
        import soundfile as sf
        import torch
        import torchaudio
        from generation_guard import unusable_reason
        from qwen_tts import Qwen3TTSModel

        revision = verify_model(MODEL)
        if (sys.version_info[:3] != (3, 11, 16) or torch.version.cuda != "12.6"
                or torchaudio.__version__ != torch.__version__
                or not callable(Qwen3TTSModel.generate_voice_clone)):
            raise ValueError("runtime mismatch")
        if sys.argv[1:] == ["--check"]:
            emit("artifact_verified", revision=revision)
            return 0
        if sys.argv[1:] or torch.cuda.device_count() != 1 or not torch.cuda.is_bf16_supported():
            raise ValueError("execution environment")

        with REFERENCE.open("rb") as handle:
            media = handle.read(1048577)
        payload = request(sys.stdin.buffer.read(MAX_REQUEST + 1), media)
        model = Qwen3TTSModel.from_pretrained(str(MODEL), device_map="cuda:0",
            dtype=torch.bfloat16, attn_implementation="sdpa", local_files_only=True, use_safetensors=True)
        defaults = model.generate_defaults or {}
        sampling = {key: defaults.get(key) if defaults.get(key) is not None else fallback
                    for key, fallback in SAMPLING.items()}
        emit("ready", revision=revision)
        from io import BytesIO
        wavs, rate = model.generate_voice_clone(
            text=payload["text"], ref_text=payload["refText"], language="English",
            ref_audio=(sf.read(BytesIO(media), dtype="float32")[0], 24000),
            x_vector_only_mode=False, temperature=1.05, subtalker_temperature=1.05, **sampling)
        audio = np.asarray(wavs[0])
        if (len(wavs) != 1 or rate != 24000 or audio.ndim != 1 or audio.size * 2 + 44 > 12 * 1024 * 1024
                or not np.isfinite(audio).all() or unusable_reason(audio, rate, payload["text"])):
            raise ValueError("output format")
        partial = OUTPUT / "output.partial"
        with partial.open("xb") as handle:
            sf.write(handle, audio, rate, format="WAV", subtype="PCM_16")
        destination = OUTPUT / "output.wav"
        partial.rename(destination)
        from worker import sha256
        emit("generated", revision=revision, sha256=sha256(destination), size=destination.stat().st_size)
        return 0
    except Exception:
        emit("failed")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
