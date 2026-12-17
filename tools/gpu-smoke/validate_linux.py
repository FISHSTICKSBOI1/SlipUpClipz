"""Validate the installed Linux wheel set without initializing CUDA."""
import importlib.metadata
import json
import os
import platform
import re
import sys

from worker import HERE, deny_python_network, verify_pilot_reference


def main():
    if (sys.platform, platform.machine(), sys.version_info[:3]) != ("linux", "x86_64", (3, 11, 16)):
        raise SystemExit("Expected Linux x86-64 and CPython 3.11.16")
    lock = (HERE / "requirements.linux-x86_64.lock").read_text(encoding="utf-8")
    pins = re.findall(r"(?m)^([\w-]+)==([^\s;]+)", lock)
    if not pins or any(importlib.metadata.version(name) != version for name, version in pins):
        raise SystemExit("Installed package version differs from Linux lock")
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    sys.addaudithook(deny_python_network)

    import numpy as np
    import soundfile as sf
    import torch
    import torchaudio
    from qwen_tts import Qwen3TTSModel

    if torch.version.cuda != "12.6" or torch.cuda.is_initialized():
        raise SystemExit("Unexpected CUDA build or initialization")
    reference = HERE / "reference.espeak-ng.wav"
    manifest = json.loads((HERE / "reference.manifest.json").read_text(encoding="utf-8"))
    verify_pilot_reference(reference, manifest["sha256"])
    pcm, rate = sf.read(reference, dtype="float32")
    rms = torch.from_numpy(pcm).square().mean().sqrt().item()
    if rate != 24000 or not np.isfinite(pcm).all() or not 0.01 < rms < 1:
        raise SystemExit("Unexpected reference PCM")
    if not callable(Qwen3TTSModel.generate_voice_clone):
        raise SystemExit("Expected Qwen clone entry point")
    print(json.dumps({"status": "linux_cpu_verified", "pins": len(pins),
                      "torch": torch.__version__, "torchaudio": torchaudio.__version__,
                      "cuda_build": torch.version.cuda, "reference_rms": rms}))


if __name__ == "__main__":
    main()
