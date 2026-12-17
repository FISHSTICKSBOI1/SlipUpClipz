"""Print only allowlisted CUDA observations. Runs without a model or wheels."""
import ctypes
import os
import re
import sys


def emit(key, value):
    print(f"{key}={value}", flush=True)


def visibility(key):
    value = os.environ.get(key)
    if value is None:
        return "unset"
    if value in ("", "-1", "none", "void"):
        return "hidden"
    if value == "all":
        return "all"
    return "selected" if re.fullmatch(r"(?:[0-9]+|(?:GPU|MIG)-[a-fA-F0-9-]+)(?:,(?:[0-9]+|(?:GPU|MIG)-[a-fA-F0-9-]+))*", value) else "other"


def driver_probe():
    try:
        driver = ctypes.CDLL("libcuda.so.1")
    except OSError:
        emit("driver_library", "unavailable")
        return False
    emit("driver_library", "loaded")
    version = ctypes.c_int()
    if driver.cuDriverGetVersion(ctypes.byref(version)) == 0:
        emit("driver_api_version", version.value)
    result = driver.cuInit(0)
    emit("driver_init_code", result)
    if result:
        return False
    count = ctypes.c_int()
    result = driver.cuDeviceGetCount(ctypes.byref(count))
    emit("driver_count_code", result)
    emit("driver_device_count", count.value)
    if result or count.value != 1:
        return False
    device = ctypes.c_int()
    name = ctypes.create_string_buffer(128)
    if driver.cuDeviceGet(ctypes.byref(device), 0) or driver.cuDeviceGetName(name, len(name), device):
        return False
    matched = name.value == b"NVIDIA GeForce RTX 4090"
    emit("driver_device", "RTX_4090" if matched else "other")
    if not matched:
        return False
    context = ctypes.c_void_p()
    result = driver.cuDevicePrimaryCtxRetain(ctypes.byref(context), device)
    emit("driver_context_code", result)
    if not result:
        driver.cuDevicePrimaryCtxRelease_v2(device)
    return result == 0


def torch_probe():
    try:
        import torch
        import torchaudio
    except ModuleNotFoundError as error:
        emit("torch_state", "missing" if error.name == "torch" else "import_failed")
        return None if error.name == "torch" else False
    except (ImportError, OSError, RuntimeError):
        emit("torch_state", "import_failed")
        return False
    emit("torch_state", "loaded")
    emit("torch_version", torch.__version__ if re.fullmatch(r"\d+\.\d+\.\d+\+cu\d+", torch.__version__) else "other")
    emit("torchaudio_version", torchaudio.__version__ if re.fullmatch(r"\d+\.\d+\.\d+\+cu\d+", torchaudio.__version__) else "other")
    emit("torch_cuda_build", torch.version.cuda if re.fullmatch(r"\d+\.\d+", torch.version.cuda or "") else "other")
    step = "availability"
    try:
        available = torch.cuda.is_available()
        emit("torch_available", str(bool(available)).lower())
        step = "count"
        count = torch.cuda.device_count()
        emit("torch_device_count", count)
        step = "initialize"
        torch.cuda.init()
        step = "device_name"
        matched = torch.cuda.get_device_name(0) == "NVIDIA GeForce RTX 4090"
        emit("torch_device", "RTX_4090" if matched else "other")
        step = "bfloat16"
        supported = torch.cuda.get_device_capability() == (8, 9) and torch.cuda.is_bf16_supported(including_emulation=False)
        emit("torch_bfloat16", str(bool(supported)).lower())
        if not (available and count == 1 and matched and supported
                and torch.__version__ == torchaudio.__version__ == "2.11.0+cu126" and torch.version.cuda == "12.6"):
            return False
        step = "matmul"
        x = torch.ones((16, 16), device="cuda", dtype=torch.bfloat16)
        y = x @ x
        torch.cuda.synchronize()
        return y.dtype == torch.bfloat16 and y[0, 0].item() == 16
    except Exception as error:
        message = str(error).lower()
        reason = "other"
        for marker, category in (("no nvidia driver", "driver_missing"), ("driver version is insufficient", "driver_old"),
                                 ("operation not permitted", "operation_denied"), ("permission denied", "permission_denied"),
                                 ("no cuda gpus", "no_devices"), ("unknown error", "unknown_cuda_error")):
            if marker in message:
                reason = category
                break
        emit("torch_error_step", step)
        emit("torch_error_category", reason)
        return False


def runtime_probe():
    try:
        runtime = ctypes.CDLL("/pilot/cuda-preflight/libcudart.so.12")
    except OSError:
        emit("runtime_library", "unavailable")
        return False
    emit("runtime_library", "loaded")
    version = ctypes.c_int()
    if runtime.cudaRuntimeGetVersion(ctypes.byref(version)) == 0:
        emit("runtime_version", version.value)
    count = ctypes.c_int()
    result = runtime.cudaGetDeviceCount(ctypes.byref(count))
    emit("runtime_count_code", result)
    emit("runtime_device_count", count.value)
    if result or count.value != 1:
        return False
    pointer = ctypes.c_void_p()
    result = runtime.cudaMalloc(ctypes.byref(pointer), ctypes.c_size_t(16))
    emit("runtime_allocation_code", result)
    return result == 0 and runtime.cudaFree(pointer) == 0


if __name__ == "__main__":
    for key in ("CUDA_VISIBLE_DEVICES", "NVIDIA_VISIBLE_DEVICES"):
        emit(key, visibility(key))
    for key in ("LD_LIBRARY_PATH", "PYTORCH_NVML_BASED_CUDA_CHECK"):
        emit(key, "set" if key in os.environ else "unset")
    for name in ("nvidiactl", "nvidia0", "nvidia-uvm"):
        emit(name, "present" if os.path.exists(f"/dev/{name}") else "missing")
    driver_ok = driver_probe()
    runtime_ok = runtime_probe()
    torch_ok = torch_probe()
    emit("driver_probe", "pass" if driver_ok else "fail")
    emit("runtime_probe", "pass" if runtime_ok else "fail")
    emit("torch_probe", "pass" if torch_ok else "unavailable" if torch_ok is None else "fail")
    sys.exit(0 if driver_ok and runtime_ok and (torch_ok is True or (torch_ok is None and "--driver-ok" in sys.argv)) else 1)
