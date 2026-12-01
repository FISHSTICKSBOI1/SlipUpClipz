"""Local, approval-gated orchestration of one disposable Runpod smoke Pod."""

import argparse
import base64
import hashlib
import http.client
import inspect
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave
import zipfile

from worker import PROMPT, sha256, verify_model, verify_pilot_reference

HERE = Path(__file__).resolve().parent
STAGE = Path("D:/SlipUpClipz-GPU-Validation")
BUNDLE = "slipupclipz-gpu-smoke-linux-x86_64.tar"
BUNDLE_HASH = "46ed6fe6156b7dcac03a6e859ee8e516f8e85242a8582e3f96ebd30c404709bd"
REF_HASH = "af348bcbf8bb7918564b44632418cbc83b7095c036ef57ad88a7767cd7676938"
SYNTHETIC_INPUTS = {"bundleSha256": BUNDLE_HASH, "referenceSha256": REF_HASH, "prompt": PROMPT}
CUDA_RUNTIME_WHEEL = "nvidia_cuda_runtime_cu12-12.6.77-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl"
CUDA_RUNTIME_WHEEL_HASH = "ba3b56a4f896141e25e19ab287cd71e52a6a0f4b29d0d31609f60e3b4d5219b7"
CUDA_RUNTIME_HASH = "095296727cfb5f51e5b3ae69a3cb88cbd7b6592f314ace0fdfc4e1d758c2aa85"
IMAGE = "nvidia/cuda@sha256:2c8193530ecc423e0f123d0c85b68a15d1395adcddabfc943e2523dbfde172e1"
GPU = "NVIDIA GeForce RTX 4090"
PREFIX = "slipupclipz-qwen-smoke-"
PREVIOUS_POD = "wm2se5lbs3z2dg"
SOURCES = ("runpod_smoke.py", "worker.py", "deny_egress.py", "pod-bootstrap.sh",
           "pod-preflight.sh", "pod-inference.sh", "model-manifest.json", "cuda-probe.py")
RUN_SECONDS = 50 * 60
CLEANUP_SECONDS = 60 * 60
API = "https://api.runpod.io/v2"
CATALOG = API + "/catalog/gpus?include=AVAILABILITY&product=POD&cloud=SECURE&count=1&minCudaVersion=12.6"
ACCOUNT = "https://api.runpod.io/graphql"
REGION = r"[A-Z]{2,3}(?:-[A-Z0-9]{2,6})+-[0-9]+"
POD_ID = r"[a-z0-9][a-z0-9_-]{7,79}"
DISK_HOURLY_USD = 30 * 0.10 / (30 * 24)
MAX_HOURLY_USD = 1.00
UPLOAD_CHUNK = 64 * 1024 * 1024
UPLOAD_RETRIES = 3
UPLOAD_RESERVE_SECONDS = 600
PILOT_LIMITS = {"watchdogStartsAfterSeconds": RUN_SECONDS, "deleteBySeconds": CLEANUP_SECONDS,
                "topUpAllowed": False}


class Stop(Exception):
    pass


class HostKeyMismatch(Stop):
    pass


class CommandFailure(Stop):
    def __init__(self, stage, *, status=None, outcome="exit"):
        self.status = status
        self.outcome = outcome
        detail = f"exit {status}" if outcome == "exit" else outcome
        super().__init__(f"{stage} failed ({detail})")


class CreateOutcomeUnknown(Stop):
    pass


class ApiStatus(Stop):
    def __init__(self, method, status, *, category=None, request_id=None):
        suffix = f" ({category})" if category else ""
        super().__init__(f"Runpod {method} returned HTTP {status}{suffix}")
        self.method = method
        self.status = status
        self.category = category
        self.request_id = request_id


def classify_create_error(error):
    try:
        body = json.loads(error.read(16385))
    except (OSError, ValueError, http.client.HTTPException):
        body = None
    message = ""
    if isinstance(body, dict):
        message = " ".join(str(body.get(key, "")) for key in ("title", "detail", "message")).lower()
    if error.code in (401, 403):
        category = "authorization_denied"
    elif (re.search(r"\bno(?: longer)?(?: any)? instances(?: currently)? available\b", message)
          or any(phrase in message for phrase in ("no gpu capacity", "no available gpu",
                                                  "insufficient gpu capacity", "out of stock"))):
        category = "no_matching_capacity"
    elif error.code in (400, 422):
        category = "request_rejected"
    elif error.code == 429:
        category = "rate_limited"
    else:
        category = "provider_error"
    request_id = error.headers.get("x-request-id", "") if error.headers else ""
    if not re.fullmatch(r"[0-9a-fA-F-]{16,64}", request_id):
        request_id = None
    return ApiStatus("POST", error.code, category=category, request_id=request_id)


def require(ok, message):
    if not ok:
        raise Stop(message)


def command(args, stage, *, timeout=30, input=None):
    # Do not expose provider credentials to OpenSSH or other subprocesses.
    env = {k: v for k, v in os.environ.items() if k.upper() != "RUNPOD_API_KEY"}
    try:
        result = subprocess.run(args, input=input, capture_output=True, env=env,
                                timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        raise CommandFailure(stage, outcome="timeout") from None
    except OSError:
        raise CommandFailure(stage, outcome="launch_error") from None
    if args[0] in ("ssh", "scp") and any(message in result.stderr for message in (
        b"REMOTE HOST IDENTIFICATION HAS CHANGED", b"Host key verification failed",
    )):
        raise HostKeyMismatch("SSH host key did not match the pinned identity")
    if result.returncode:
        outcome = "exit"
        if args[0] == "ssh" and result.returncode == 255:
            outcome = "connection_refused" if b"Connection refused" in result.stderr else "ssh_interrupted"
        raise CommandFailure(stage, status=result.returncode, outcome=outcome)
    return result.stdout


def powershell(script, stage):
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    executable = shutil.which("pwsh") or "powershell.exe"
    return command([executable, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], stage)


def local_api_key():
    key = os.environ.pop("RUNPOD_API_KEY", "")
    if key or os.name != "nt":
        return key
    # Read the current Windows user's DPAPI-protected credential. PowerShell
    # writes to a captured pipe only. The key is never a command argument.
    script = """
$ErrorActionPreference = 'Stop'
$path = Join-Path $env:LOCALAPPDATA 'SlipUpClipzDev/runpod-api-key.clixml'
$secret = Import-Clixml -LiteralPath $path
if ($secret -isnot [Security.SecureString]) { throw 'Expected a SecureString' }
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
"""
    return powershell(script, "Local DPAPI credential").decode("ascii").strip()


def shell_script(name):
    return (HERE / name).read_text(encoding="utf-8")


def public_key(value):
    fields = value.strip().split()
    require(len(fields) >= 2 and fields[0] == "ssh-ed25519"
            and re.fullmatch(r"[A-Za-z0-9+/=]+", fields[1]), "Expected an Ed25519 public key")
    return " ".join(fields[:2])


def file_set(archive):
    manifest = json.loads((HERE / "model-manifest.json").read_text())
    items = {item["path"]: item for item in manifest["files"]}
    with tarfile.open(archive, "r:") as tar:
        for entry in tar:
            expected = items.pop(entry.name, None)
            require(expected and entry.isfile() and entry.size == expected["bytes"],
                    "Model tar contains an unexpected entry")
            with tar.extractfile(entry) as stream:
                require(hashlib.file_digest(stream, "sha256").hexdigest() == expected["sha256"],
                        "Model tar checksum mismatch")
    require(not items, "Model tar is missing pinned files")
    return manifest["revision"]


def prepare(stage, key):
    require(sha256(stage / BUNDLE) == BUNDLE_HASH, "Linux bundle checksum mismatch")
    verify_pilot_reference(HERE / "reference.espeak-ng.wav", REF_HASH)
    for executable in ("ssh", "scp", "ssh-keygen"):
        require(shutil.which(executable), f"{executable} is unavailable")
    expected = public_key(Path(str(key) + ".pub").read_text())
    try:
        derived = command(["ssh-keygen", "-y", "-P", "", "-f", str(key)], "Local SSH key")
    except Stop:
        # For a passphrase-protected key, require the existing agent to hold it.
        listing = command(["ssh-add", "-L"], "Local SSH agent")
        require(any(line.startswith(expected + " ") or line == expected
                    for line in listing.decode().splitlines()), "Load the pilot key into ssh-agent")
    else:
        require(public_key(derived.decode()) == expected, "Pilot SSH key pair mismatch")

    archive = stage / "qwen-model.tar"
    if not archive.exists():
        manifest = json.loads((HERE / "model-manifest.json").read_text())
        cache = Path(os.environ["LOCALAPPDATA"]) / (
            "SlipUpClipz/ai-runtime/models/huggingface/hub/"
            "models--Qwen--Qwen3-TTS-12Hz-0.6B-Base/snapshots"
        ) / manifest["revision"]
        verify_model(cache)
        size = sum(item["bytes"] for item in manifest["files"])
        require(shutil.disk_usage(stage).free > size + 100_000_000, "Insufficient staging disk space")
        with tempfile.TemporaryDirectory(prefix="model-stage-", dir=stage) as temporary:
            candidate = Path(temporary) / archive.name
            with tarfile.open(candidate, "w") as tar:
                for item in manifest["files"]:
                    tar.add(cache / item["path"], arcname=item["path"], recursive=False)
            file_set(candidate)
            # An atomic, no-overwrite publication on the same filesystem.
            os.link(candidate, archive)
    revision = file_set(archive)
    return {"modelRevision": revision, "modelArchiveSha256": sha256(archive), "userPublicKey": expected}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


class Runpod:
    def __init__(self, key):
        require(key and not any(c.isspace() for c in key), "Runpod API key unavailable")
        self.key = key
        self.opener = urllib.request.build_opener(NoRedirect)

    def request(self, method, path, data=None):
        return self._request(method, API + path, data)

    def _request(self, method, url, data=None):
        headers = {"Authorization": f"Bearer {self.key}", "Content-Type": "application/json"}
        request = urllib.request.Request(url, method=method, headers=headers,
                                         data=json.dumps(data).encode() if data is not None else None)
        try:
            with self.opener.open(request, timeout=12) as response:
                if method == "POST" and url == API + "/pods":
                    require(response.status == 201, "Unexpected HTTP response to the on-demand Pod request")
                raw = response.read(2_000_001)
                require(len(raw) <= 2_000_000, "Runpod response exceeded size limit")
                if method == "GET":
                    require(raw, "Runpod returned an empty lookup response")
                    result = json.loads(raw)
                    require(isinstance(result, (dict, list)), "Runpod returned an invalid lookup response")
                    return result
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            if error.code == 404 and method in ("GET", "DELETE") and url.startswith(API + "/pods/"):
                return None
            if method == "POST" and url == API + "/pods":
                raise classify_create_error(error) from None
            raise ApiStatus(method, error.code) from None
        except (OSError, ValueError, http.client.HTTPException):
            raise Stop(f"Runpod {method} outcome unavailable") from None

    def inventory(self, path, field, **filters):
        rows, cursors, page_filters = [], set(), filters
        for _ in range(10):
            query = "?" + urllib.parse.urlencode(page_filters) if page_filters else ""
            page = self.request("GET", path + query)
            items = page.get(field) if isinstance(page, dict) else None
            paging = page.get("pagination") if isinstance(page, dict) else None
            require(isinstance(items, list) and all(isinstance(item, dict) for item in items)
                    and isinstance(paging, dict) and type(paging.get("hasNextPage")) is bool,
                    "Unexpected Runpod inventory response")
            rows.extend(items)
            if not paging["hasNextPage"]:
                return rows
            cursor = paging.get("nextCursor")
            require(isinstance(cursor, str) and 0 < len(cursor) <= 1024 and cursor not in cursors,
                    "Unexpected Runpod inventory cursor")
            cursors.add(cursor)
            page_filters = {**filters, "cursor": cursor}
        raise Stop("Runpod inventory exceeded the page limit")

    def list_pods(self):
        return self.inventory("/pods", "pods")

    def get(self, pod_id):
        require(isinstance(pod_id, str) and re.fullmatch(POD_ID, pod_id), "Invalid Pod ID")
        return self.request("GET", f"/pods/{pod_id}")

    def checkout_preflight(self, country=None):
        previous = self.get(PREVIOUS_POD)
        inventory = self.inventory("/pods", "pods", includeClusterPods="true")
        queued = self.inventory("/queued-pods", "queuedPods")
        volumes = self.inventory("/network-volumes", "networkVolumes")
        global_volumes = self.inventory("/global-volumes", "globalVolumes")
        gpu_id = urllib.parse.quote(GPU, safe="")
        url, filters = CATALOG.split("?", 1)
        if country is not None:
            require(isinstance(country, str) and re.fullmatch(r"[A-Z]{2}", country), "Invalid catalog country")
            filters += "&" + urllib.parse.urlencode({"countryCodes": country})
        gpu = self._request("GET", f"{url}/{gpu_id}?{filters}")
        require(isinstance(gpu, dict) and gpu.get("id") == GPU, "RTX 4090 catalog entry is missing")
        price = (gpu.get("price") or {}).get("secure")
        regions = [dc for dc in gpu.get("dataCenters", []) if isinstance(dc, dict)
                   and re.fullmatch(REGION, str(dc.get("id", "")))
                   and dc.get("availability") in ("HIGH", "MEDIUM", "LOW")]
        try:
            response = self._request("POST", ACCOUNT, {"query": "query { myself { clientBalance currentSpendPerHr } }"})
        except ApiStatus as error:
            if error.status not in (401, 403):
                raise
            response = None  # Billing console confirmation can supply the missing balance.
        account = (response.get("data") or {}).get("myself") if isinstance(response, dict) and not response.get("errors") else None
        balance = account.get("clientBalance") if isinstance(account, dict) else None
        spend = account.get("currentSpendPerHr") if isinstance(account, dict) else None
        return {
            "previousPodAbsent": previous is None and not any(p.get("id") == PREVIOUS_POD for p in inventory),
            "podCount": len(inventory),
            "otherPilotPods": sum(str(p.get("name", "")).startswith(PREFIX) for p in inventory),
            "queuedPodCount": len(queued),
            "networkVolumeCount": len(volumes),
            "globalVolumeCount": len(global_volumes),
            "pilotNamedNetworkVolumes": sum(
                str(v.get("name", "")).startswith(PREFIX) or PREVIOUS_POD in str(v.get("name", "")) for v in volumes
            ),
            "balanceUsd": balance if type(balance) in (float, int) and math.isfinite(balance) else None,
            "currentAccountSpendPerHourUsd": spend if type(spend) in (float, int) and math.isfinite(spend) else None,
            "secureCatalogHourlyUsd": price if type(price) in (float, int) and math.isfinite(price) and price > 0 else None,
            "catalogMinRamGb": gpu.get("minRam") if type(gpu.get("minRam")) is int else None,
            "catalogMinVcpu": gpu.get("minVcpuCount") if type(gpu.get("minVcpuCount")) is int else None,
            "catalogVramGb": gpu.get("memory") if type(gpu.get("memory")) is int else None,
            "datacenterCandidates": [{"id": dc["id"], "stock": dc["availability"]} for dc in regions]
            if gpu.get("secure") is True and gpu.get("availability") in ("HIGH", "MEDIUM", "LOW") else [],
        }


def plan_digest(plan):
    return hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def save_json(path, data, exclusive=False):
    with path.open("x" if exclusive else "w", encoding="utf-8") as output:
        json.dump(data, output, indent=2)
        output.write("\n")
        output.flush()
        os.fsync(output.fileno())


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def verified_termination(directory):
    try:
        receipt = read_json(directory / "terminated.json")
    except (OSError, ValueError):
        return False
    return (isinstance(receipt, dict) and receipt.get("verified") is True
            and isinstance(receipt.get("podId"), str)
            and re.fullmatch(POD_ID, receipt["podId"]) is not None)


def recorded_pod_id(directory):
    try:
        record = read_json(directory / "pod.json")
    except (OSError, ValueError):
        return None
    pod_id = record.get("podId") if isinstance(record, dict) else None
    return pod_id if isinstance(pod_id, str) and re.fullmatch(POD_ID, pod_id) else None


def pod_spec(region):
    require(isinstance(region, str) and (region == "ANY" or re.fullmatch(REGION, region)),
            "Select an approved Runpod datacenter or ANY")
    return {
        "cloud": "SECURE", "gpu": {"id": GPU, "count": 1, "minCudaVersion": "12.6",
                                    "minRamPerGpu": 35, "minVcpuCountPerGpu": 4},
        "dataCenterIds": [] if region == "ANY" else [region], "image": IMAGE, "disk": 30,
        "globalNetworking": False, "ports": ["22/tcp"], "startSsh": False, "startJupyter": False,
    }


def identity_matches(pod, name, pod_id):
    return pod.get("id") == pod_id and pod.get("name") == name


def terminate(api, name, pod_id, deadline):
    """Delete only this run's Pod and verify by ID and inventory."""
    delete_submitted = False
    while time.time() < deadline:
        try:
            if pod_id is None:
                matches = [pod for pod in api.list_pods() if pod.get("name") == name]
                require(len(matches) <= 1, "Multiple Pods have the pilot name; use the Runpod console")
                if matches:
                    pod_id = matches[0].get("id")
            if pod_id:
                pod = api.get(pod_id)
                if pod is None:
                    # Immediately after create, both lookups can be stale.
                    if delete_submitted and not any(p.get("id") == pod_id or p.get("name") == name
                                                    for p in api.list_pods()):
                        return pod_id
                elif identity_matches(pod, name, pod_id):
                    if pod.get("status") == "TERMINATED":
                        if not any(p.get("id") == pod_id or p.get("name") == name for p in api.list_pods()):
                            return pod_id
                    else:
                        api.request("DELETE", f"/pods/{pod_id}")
                        delete_submitted = True
                else:
                    raise Stop("Pod identity mismatch; use the Runpod console")
        except Stop as error:
            if "use the Runpod console" in str(error):
                raise
        time.sleep(3)
    state = "delete submitted" if delete_submitted else "no confirmed deletion"
    raise Stop(f"Termination unverified for {name} ({state}); check the Runpod console now")


def check_hourly_rate(pod, plan):
    compute = pod.get("cost")
    require(type(compute) in (float, int) and math.isfinite(compute) and compute > 0,
            "Allocated hourly rate is missing")
    hourly = compute + DISK_HOURLY_USD
    require(hourly <= min(plan["maxHourlyUsd"], MAX_HOURLY_USD), "Allocated hourly rate exceeds approval")
    return hourly


def check_pod(pod, plan):
    spec = plan["pod"]
    gpu = pod.get("gpu") or {}
    mounts = pod.get("mounts")
    region = pod.get("dataCenterId")
    require(pod.get("cloud") == "SECURE" and isinstance(region, str) and re.fullmatch(REGION, region)
            and (not spec["dataCenterIds"] or region in spec["dataCenterIds"])
            and gpu.get("count") == 1 and gpu.get("id") == GPU
            and pod.get("image") == IMAGE and pod.get("disk") == 30
            and isinstance(mounts, dict) and not any(mounts.values()) and pod.get("ports") == ["22/tcp"]
            and (pod.get("globalNetworking") or {}).get("enabled") is False
            and gpu.get("memory", 0) >= 35 and gpu.get("vcpuCount", 0) >= 4,
            "Allocated Pod does not match the approved specification")
    return check_hourly_rate(pod, plan)


def ssh_endpoint(pod):
    try:
        # Use the connection data only. Never execute provider-supplied SSH commands.
        direct = (pod.get("ssh") or {}).get("direct") or {}
        address = ipaddress.IPv4Address(direct.get("host"))
        port = direct.get("port")
    except (ValueError, AttributeError):
        return None
    if pod.get("status") == "RUNNING" and address.is_global and type(port) is int and 1 <= port <= 65535:
        return str(address), port
    return None


def watchdog(directory, key):
    state = read_json(directory / "intent.json")
    api = Runpod(key)
    (directory / "watchdog-ready").touch(exist_ok=False)
    while time.time() < state["start"] + RUN_SECONDS:
        if verified_termination(directory):
            return
        time.sleep(2)
    if not verified_termination(directory):
        pod_id = terminate(api, state["name"], recorded_pod_id(directory), state["start"] + CLEANUP_SECONDS)
        save_json(directory / "watchdog-terminated.json", {"podId": pod_id, "verified": True})


def start_watchdog(directory, key):
    flags = (subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name == "nt" else 0
    env = {k: v for k, v in os.environ.items() if k.upper() != "RUNPOD_API_KEY"}
    with (directory / "watchdog.log").open("xb") as log:
        child = subprocess.Popen([sys.executable, "-B", __file__, "_watchdog", str(directory)],
                                 stdin=subprocess.PIPE, stdout=log, stderr=log, env=env,
                                 creationflags=flags, start_new_session=os.name != "nt")
    child.stdin.write(key.encode() + b"\n")
    child.stdin.close()
    for _ in range(50):
        if (directory / "watchdog-ready").exists():
            return
        if child.poll() is not None:
            break
        time.sleep(.1)
    raise Stop("Cleanup watchdog did not start")


EXECUTION_STAGES = ("bundle_integrity", "bundle_extract", "model_extract", "dependencies",
                    "model_reference", "cuda", "inference")
STREAM_LIMIT = 16384
DIAGNOSTIC_READ = """
for stage in %s; do
    for field in status stdout stderr; do
        path=/pilot/diagnostics/$stage.$field
        if test -f "$path"; then
            printf '%%s %%s ' "$stage" "$field"
            head -c 16384 "$path" | base64 -w0
            printf '\\n'
        fi
    done
done
""" % " ".join(EXECUTION_STAGES)


def summarize_stream(data):
    # Retain only fixed classifications. Remote paths, values and arbitrary
    # exception text can contain credentials and must never enter the report.
    content = data.lower()
    markers = {
        "checksum_failed": b"checksum did not match",
        "checksum_ok": b"slipupclipz-gpu-smoke-linux-x86_64.tar: ok",
        "disk_full": b"no space left on device",
        "permission_denied": b"permission denied",
        "missing_file": b"no such file or directory",
        "missing_distribution": b"no matching distribution found",
        "package_hash_mismatch": b"do not match the hashes",
        "dependency_conflict": b"resolutionimpossible",
        "missing_module": b"modulenotfounderror",
        "import_error": b"importerror",
        "shared_library_load": b"cannot open shared object file",
        "cuda_oom": b"cuda out of memory",
        "cuda_driver": b"found no nvidia driver",
        "cuda_probe_ok": b"cuda_probe_ok",
        "cpu_validation_ok": b'"status": "linux_cpu_verified"',
        "model_verified": b'"status": "model_verified"',
        "worker_started": b'"status": "started"',
        "worker_generated": b'"status": "generated"',
    }
    signals = [name for name, marker in markers.items() if marker in content]
    for check in ("torch_version", "cuda_build", "cuda_device", "cuda_capability", "cuda_bfloat16", "cuda_matmul"):
        if f"AssertionError: {check}".encode() in data:
            signals.append(check)
    for stage in ("model_integrity", "reference", "environment", "run_directory", "generation"):
        if f'{{"status": "failed", "stage": "{stage}"}}'.encode() in data.splitlines():
            signals.append(f"worker_failed_{stage}")
    summary = {"bytesCaptured": len(data), "captureLimitReached": len(data) == STREAM_LIMIT, "signals": signals}
    cuda = cuda_observations(data)
    if cuda:
        summary["cuda"] = cuda
    return summary


def cuda_observations(data):
    fields = {
        "CUDA_VISIBLE_DEVICES": "unset|hidden|all|selected|other",
        "NVIDIA_VISIBLE_DEVICES": "unset|hidden|all|selected|other",
        "LD_LIBRARY_PATH": "set|unset", "PYTORCH_NVML_BASED_CUDA_CHECK": "set|unset",
        "nvidiactl": "present|missing", "nvidia0": "present|missing", "nvidia-uvm": "present|missing",
        "driver_library": "loaded|unavailable", "driver_probe": "pass|fail",
        "driver_api_version": r"\d{1,6}", "driver_init_code": r"\d{1,6}",
        "driver_count_code": r"\d{1,6}", "driver_device_count": r"\d{1,6}",
        "driver_context_code": r"\d{1,6}", "driver_device": "RTX_4090|other",
        "runtime_library": "loaded|unavailable", "runtime_probe": "pass|fail",
        "runtime_version": r"\d{1,6}", "runtime_count_code": r"\d{1,6}",
        "runtime_device_count": r"\d{1,6}", "runtime_allocation_code": r"\d{1,6}",
        "torch_state": "loaded|missing|import_failed", "torch_probe": "pass|fail|unavailable",
        "torch_version": r"\d{1,3}\.\d{1,3}\.\d{1,3}\+cu\d{1,4}|other",
        "torchaudio_version": r"\d{1,3}\.\d{1,3}\.\d{1,3}\+cu\d{1,4}|other",
        "torch_cuda_build": r"\d{1,3}\.\d{1,3}|other", "torch_device_count": r"\d{1,6}",
        "torch_available": "true|false", "torch_bfloat16": "true|false", "torch_device": "RTX_4090|other",
        "torch_error_step": "availability|count|initialize|device_name|bfloat16|matmul",
        "torch_error_category": "driver_missing|driver_old|operation_denied|permission_denied|no_devices|unknown_cuda_error|other",
    }
    observations = {}
    for line in data[:STREAM_LIMIT].decode("ascii", errors="replace").splitlines():
        key, _, value = line.partition("=")
        if key in fields and re.fullmatch(fields[key], value):
            observations[key] = value
    return observations


def cuda_runtime_bytes(stage):
    wheel = stage / "host-wheelhouse" / CUDA_RUNTIME_WHEEL
    require(sha256(wheel) == CUDA_RUNTIME_WHEEL_HASH, "CUDA probe wheel checksum mismatch")
    with zipfile.ZipFile(wheel) as archive:
        runtime = archive.read("nvidia/cuda_runtime/lib/libcudart.so.12")
    require(hashlib.sha256(runtime).hexdigest() == CUDA_RUNTIME_HASH, "CUDA probe library checksum mismatch")
    return runtime


TRACE_SYSCALLS = ("socket,socketpair,connect,bind,listen,accept,accept4,sendto,recvfrom,sendmsg,recvmsg,"
                  "sendmmsg,recvmmsg,shutdown,getsockname,getpeername,setsockopt,getsockopt,"
                  "ptrace,process_vm_readv,process_vm_writev,pidfd_getfd,io_uring_setup,"
                  "io_uring_enter,io_uring_register,openat,ioctl,memfd_create")


def cuda_trace_observations(data):
    calls = set(TRACE_SYSCALLS.split(","))
    events = set()
    families = {"AF_UNIX", "AF_LOCAL", "AF_INET", "AF_INET6", "AF_NETLINK", "AF_VSOCK", "AF_PACKET"}
    levels = {"SOL_SOCKET", "SOL_TCP", "SOL_IP", "SOL_IPV6", "IPPROTO_TCP", "IPPROTO_IP", "IPPROTO_IPV6"}
    options = {"SO_PASSCRED", "SO_PEERCRED", "SO_PASSSEC", "SO_REUSEADDR", "SO_REUSEPORT", "SO_RCVBUF",
               "SO_SNDBUF", "SO_RCVTIMEO", "SO_SNDTIMEO", "SO_RCVTIMEO_NEW", "SO_SNDTIMEO_NEW",
               "SO_KEEPALIVE", "SO_BINDTODEVICE", "SO_LINGER", "SO_ATTACH_FILTER", "TCP_NODELAY", "IPV6_V6ONLY"}
    for line in data[:STREAM_LIMIT].decode("ascii", errors="replace").splitlines():
        match = re.match(r"^(?:\d+\s+)?([a-z0-9_]+)\((.*)\)\s+= (-1 [A-Z0-9_]+|[0-9]+)(?:[\s<]|$)", line)
        if not match or match[1] not in calls:
            continue
        call, arguments, result = match.groups()
        error = result[3:] if result.startswith("-1 ") else ""
        if error and error not in {"EPERM", "EACCES", "ENOSYS", "EAFNOSUPPORT", "EINVAL", "ENOENT", "ECONNREFUSED", "EADDRINUSE"}:
            error = "other"
        if not error and call in {"openat", "ioctl", "memfd_create"}:
            continue
        family = arguments.split(",", 1)[0] if call in ("socket", "socketpair") else ""
        address_class = level = option = ""
        if call in ("bind", "connect"):
            address = re.match(r"^\d+(?:<[^>]*>)?,\s*\{sa_family=([A-Z0-9_]+)([^\n]*)\},\s*(\d+)$", arguments)
            if address:
                family = address[1]
                if family in ("AF_UNIX", "AF_LOCAL"):
                    if address[3] == "2":
                        address_class = "family_only"
                    elif re.match(r',\s*sun_path=@', address[2]):
                        address_class = "abstract"
                    elif re.match(r',\s*sun_path="', address[2]):
                        address_class = "pathname"
                elif family in families:
                    address_class = "non_unix"
            address_class = address_class or "unknown"
        if call in ("setsockopt", "getsockopt"):
            descriptor = re.match(r"^\d+(?:<([A-Z0-9_-]+):[^>]*>)?,\s*", arguments)
            tokens = arguments[descriptor.end():].split(",", 2) if descriptor else []
            if descriptor and (descriptor[1] or "").startswith("UNIX-"):
                family = "AF_UNIX"
            if len(tokens) == 3:
                level, option = (token.strip() for token in tokens[:2])
                level = level if level in levels or re.fullmatch(r"(?:[0-9]{1,5}|0x[0-9a-f]{1,8})", level) else "unknown"
                option = option if option in options or re.fullmatch(r"(?:[0-9]{1,5}|0x[0-9a-f]{1,8})", option) else "unknown"
        events.add((call, error, family if family in families else "", address_class, level, option))
    return [{"syscall": call, "errno": error or None, "family": family or None,
             **({"addressClass": address_class} if address_class else {}),
             **({"level": level, "option": option} if level else {})}
            for call, error, family, address_class, level, option in sorted(events)]


def trace_cuda(directory, ssh, timeout, modes, probe):
    traces = {}
    # Reuse the tested parser on the Pod. Raw paths, values and trace lines
    # never cross SSH. A file cap and bounded read also cover a noisy driver.
    parser = ("import json, re, sys\n"
              f"TRACE_SYSCALLS = {TRACE_SYSCALLS!r}\nSTREAM_LIMIT = 131072\n"
              + inspect.getsource(cuda_trace_observations)
              + "\nwith open(sys.argv[1], 'rb') as f:\n"
                "    data = f.read(STREAM_LIMIT + 1)\n"
                "with open(sys.argv[3], 'rb') as f:\n"
                "    stderr = f.read(STREAM_LIMIT).lower()\n"
                "traceState = ('tracer_denied' if b'strace:' in stderr and b'operation not permitted' in stderr\n"
                "              else 'empty' if not data else 'captured')\n"
                "print(json.dumps(dict(exitCode=int(sys.argv[2]), "
                "traceState=traceState, traceCapReached=len(data) >= STREAM_LIMIT, events=cuda_trace_observations(data))))\n")
    for mode in ("baseline", "isolated"):
        # Trace a fresh process. No model or audio is present. Keep the raw
        # trace on the disposable Pod and return only sanitized metadata.
        launch = ("umask 077; d=$(mktemp -d /pilot/cuda-preflight/trace.XXXXXX) || exit 2; "
                  "trap 'rm -f \"$d/trace\" \"$d/stderr\"; rmdir \"$d\"' EXIT; "
                  f"(ulimit -f 256; /usr/bin/strace -f -qq -yy -s 0 -e trace={TRACE_SYSCALLS} "
                  f"-o \"$d/trace\" {modes[mode]}) >/dev/null 2>\"$d/stderr\"; rc=$?; "
                  "test -f \"$d/trace\" || : >\"$d/trace\"; "
                  f'/usr/bin/python3 -I - "$d/trace" "$rc" "$d/stderr" <<\'TRACE_PARSER\'\n{parser}TRACE_PARSER\n')
        try:
            data = command([*ssh, launch], "CUDA syscall trace " + mode, timeout=min(12, timeout()), input=probe)
            require(len(data) <= STREAM_LIMIT, "Oversized CUDA trace summary")
            traces[mode] = json.loads(data)
        except Stop as error:
            traces[mode] = {"transport": getattr(error, "outcome", "blocked")}
        except ValueError:
            traces[mode] = {"transport": "invalid_summary"}
    save_json(directory / "cuda-syscalls.json", traces, exclusive=True)


def early_cuda_preflight(directory, ssh, timeout, stage, *, trace=False, unix_create=False, synthetic_only=False):
    # Fresh processes, identical environment. No user audio, model, wheels,
    # package downloads or application credentials are present at this point.
    env = "/usr/bin/env -i HOME=/home/pilot PATH=/usr/bin:/bin"
    isolation = f"{env} /usr/bin/python3 -I /opt/slipupclipz-smoke/deny_egress.py"
    if unix_create:
        isolation += " --unix-create"
    modes = {
        "ssh_environment": "/usr/bin/python3 -I - --driver-ok",
        "baseline": f"{env} /usr/bin/python3 -I - --driver-ok",
        "isolated": f"{isolation} -- /usr/bin/python3 -I - --driver-ok",
    }
    records = {}
    command([*ssh, "umask 077; set -eu; mkdir /pilot/cuda-preflight; "
             "cat > /pilot/cuda-preflight/libcudart.so.12; "
             f"printf '%s  %s\\n' {CUDA_RUNTIME_HASH} /pilot/cuda-preflight/libcudart.so.12 | sha256sum -c --status"],
            "Early CUDA runtime transfer", timeout=timeout(), input=cuda_runtime_bytes(stage))
    probe = shell_script("cuda-probe.py").encode("ascii")
    required_modes = ("baseline",) if synthetic_only else ("baseline", "isolated")
    probe_modes = required_modes if synthetic_only else modes
    for mode in probe_modes:
        try:
            # The probe returns its own fixed status markers, including on failure.
            output = command([*ssh, modes[mode] + "; status=$?; test \"$status\" -le 1"],
                             "Early CUDA " + mode, timeout=timeout(), input=probe)
            records[mode] = cuda_observations(output)
        except Stop as error:
            records[mode] = {"transport": getattr(error, "outcome", "blocked")}
            save_json(directory / "early-cuda.json", records, exclusive=True)
            raise
    save_json(directory / "early-cuda.json", records, exclusive=True)
    passed = all(records[mode].get("driver_probe") == "pass" and records[mode].get("runtime_probe") == "pass"
                 and records[mode].get("torch_probe") in ("pass", "unavailable")
                 for mode in required_modes)
    if trace:
        trace_cuda(directory, ssh, timeout, {
            "baseline": modes["baseline"],
            "isolated": f"{isolation} --trace-cuda",
        }, probe)
        # Capability check only. The workload still uses seccomp. Test as
        # pilot on the allocated Pod instead of inferring from WSL support.
        try:
            capability = command([*ssh, "if /usr/bin/unshare -Urnm /bin/true >/dev/null 2>&1; "
                                  "then printf 'available'; else printf 'unavailable'; fi"],
                                 "CUDA namespace capability", timeout=min(5, timeout()))
            namespace = capability.decode("ascii") if capability in (b"available", b"unavailable") else "unknown"
        except Stop:
            namespace = "unknown"
        save_json(directory / "cuda-isolation-capabilities.json", {"pilotUserNetMountNamespace": namespace},
                  exclusive=True)
    require(passed, "Early CUDA probe failed; see early-cuda.json")
    return records


def parse_diagnostics(payload):
    require(len(payload) <= 340_000, "Oversized diagnostic response")
    stages = {}
    for line in payload.splitlines():
        fields = line.split(b" ", 2)
        require(len(fields) == 3, "Invalid diagnostic response")
        stage, field = (value.decode("ascii") for value in fields[:2])
        require(stage in EXECUTION_STAGES and field in ("status", "stdout", "stderr"), "Invalid diagnostic field")
        record = stages.setdefault(stage, {})
        require(field not in record, "Duplicate diagnostic field")
        data = base64.b64decode(fields[2], validate=True)
        require(len(data) <= STREAM_LIMIT, "Oversized diagnostic field")
        if field == "status":
            finished = re.fullmatch(rb"finished ([0-9]{1,3}) ([0-9]{1,6})\n", data)
            if finished:
                record[field] = {"exitCode": int(finished[1]), "elapsedSeconds": int(finished[2])}
            else:
                record[field] = {"outcome": "started" if data == b"started\n" else "incomplete"}
        else:
            record[field] = summarize_stream(data)
    return stages


def save_execution_diagnostics(directory, ssh, hardware, deadline, started, failure):
    report = {"hardware": hardware, "elapsedSeconds": round(time.monotonic() - started, 3),
              "exitCode": getattr(failure, "status", None) if failure else 0,
              "outcome": getattr(failure, "outcome", "interrupted") if failure else "success"}
    # One read-only retrieval, at most eight seconds, with time reserved for
    # teardown. The independent watchdog remains armed throughout.
    timeout = min(8, int(deadline - time.time()) - 30)
    report["retrieval"] = "skipped_cleanup_reserve"
    if timeout > 0:
        try:
            data = command([*ssh, "/bin/sh -s"], "Execution diagnostics", timeout=timeout,
                           input=DIAGNOSTIC_READ.encode("ascii"))
            report["stages"] = parse_diagnostics(data)
            report["retrieval"] = "collected" if report["stages"] else "no_stage_records"
        except (Stop, OSError, ValueError):
            report["retrieval"] = "unavailable"
    try:
        save_json(directory / "execution-diagnostics.json", report, exclusive=True)
    except OSError:
        print("Could not save execution diagnostics", file=sys.stderr, flush=True)


def parse_worker_receipt(output):
    require(len(output) <= 16384, "Worker receipt exceeds capture limit")
    try:
        records = [json.loads(line) for line in output.splitlines() if line.startswith(b"{")]
        started, = (record for record in records if record.get("status") == "started")
        result, = (record for record in records if record.get("status") == "generated")
        require(started["revision"] == result["revision"]
                == read_json(HERE / "model-manifest.json")["revision"], "Output revision mismatch")
        require(type(started["pid"]) is int and started["pid"] > 0, "Worker PID invalid")
        require(result["sampling"]["temperature"] == result["sampling"]["subtalker_temperature"] == 1.05,
                "Output sampling mismatch")
        require(re.fullmatch(r"[a-f0-9]{64}", result["output_sha256"]), "Invalid output SHA-256")
        return started["pid"], result
    except (AttributeError, KeyError, TypeError, ValueError):
        raise Stop("Invalid or missing worker receipt") from None


def retrieve_wav(directory, scp, target, expected_sha256, timeout):
    audio = directory / "qwen-smoke-attempt-1.wav"
    partial = audio.with_suffix(".wav.partial")
    try:
        command([*scp, f"{target}:/pilot/private/attempt-1/output.wav", str(partial)],
                "WAV retrieval", timeout=timeout)
        size = partial.stat().st_size
        require(44 + 7200 * 2 <= size <= 4096 + 288000 * 2, "Invalid output WAV size")
        require(sha256(partial) == expected_sha256, "Output SHA-256 mismatch")
        with wave.open(str(partial), "rb") as wav:
            frames = wav.getnframes()
            require((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, 24000)
                    and 7200 <= frames <= 288000, "Invalid output WAV format")
            require(len(wav.readframes(frames)) == frames * 2, "Truncated output WAV")
        partial.replace(audio)
    except (EOFError, OSError, wave.Error):
        raise Stop("Output WAV missing, unreadable, or invalid") from None
    finally:
        partial.unlink(missing_ok=True)
    return {"filename": audio.name, "encoding": "mono PCM16 WAV", "sampleRateHz": 24000,
            "durationSeconds": frames / 24000, "sizeBytes": size, "sha256": expected_sha256}


def upload_archive(ssh, path, name, digest, deadline, check_health, record):
    require(name in (BUNDLE, "qwen-model.tar"), "Unknown upload artifact")
    require(re.fullmatch(r"[a-f0-9]{64}", digest), "Invalid upload digest")
    size = path.stat().st_size
    partial = f"/pilot/{name}.partial"
    final = f"/pilot/{name}"
    retries = 0
    started = time.monotonic()

    def remote(script, data=None, limit=120):
        timeout = min(limit, int(deadline - time.time()) - UPLOAD_RESERVE_SECONDS)
        require(timeout > 0, "Upload time budget exhausted")
        locked = "umask 077; exec flock -w 5 /pilot/.upload.lock /bin/sh -ec " + shlex.quote(script)
        return command([*ssh, locked], "Artifact transfer", timeout=timeout, input=data)

    with path.open("rb") as source:
        offset = 0
        reconcile = True
        while True:
            try:
                if reconcile:
                    check_health()
                    raw = remote(f"if test -f {final}; then printf 'complete '; wc -c < {final}; "
                                 f"else touch {partial}; wc -c < {partial}; fi", limit=12)
                    if raw.startswith(b"complete "):
                        require(raw.split() == [b"complete", str(size).encode()], "Final archive size mismatch")
                        checksum = remote(f"sha256sum < {final}", limit=60).split()
                        require(checksum and checksum[0] == digest.encode(), "Final archive checksum mismatch")
                        record(name, "verified_complete", size, started)
                        return
                    require(re.fullmatch(rb"\s*[0-9]{1,12}\s*", raw), "Invalid remote upload size")
                    offset = int(raw)
                    require(offset <= size, "Oversized partial archive")
                    free = remote("df -PB1 /pilot | awk 'NR==2 {print $4}'", limit=12)
                    require(re.fullmatch(rb"\s*[0-9]{1,16}\s*", free) and int(free) >= size - offset,
                            "Insufficient disk space for archive upload")
                    if offset:
                        checksum = remote(f"sha256sum < {partial}", limit=45).split()
                        source.seek(0)
                        prefix = hashlib.sha256()
                        left = offset
                        while left:
                            block = source.read(min(left, UPLOAD_CHUNK))
                            require(block, "Local upload archive changed")
                            prefix.update(block)
                            left -= len(block)
                        require(checksum and checksum[0] == prefix.hexdigest().encode(), "Partial archive checksum mismatch")
                    reconcile = False
                    record(name, "verified_offset", offset, started)
                if offset == size:
                    remote(f"test \"$(wc -c < {partial})\" -eq {size}; "
                           f"printf '%s  %s\\n' {digest} {partial} | sha256sum -c --status; "
                           f"test ! -e {final}; mv -T {partial} {final}", limit=60)
                    record(name, "verified_complete", size, started)
                    return
                source.seek(offset)
                chunk = source.read(min(UPLOAD_CHUNK, size - offset))
                require(chunk, "Local upload archive changed")
                # An interrupted cat leaves a prefix. Never append to an unexpected offset.
                remote(f"test \"$(wc -c < {partial})\" -eq {offset}; cat >> {partial}; "
                       f"test \"$(wc -c < {partial})\" -eq {offset + len(chunk)}", chunk)
                offset += len(chunk)
                record(name, "uploaded", offset, started)
            except CommandFailure as error:
                record(name, error.outcome, offset, started, error.status)
                if error.outcome not in ("ssh_interrupted", "connection_refused", "timeout") or retries >= UPLOAD_RETRIES:
                    raise
                retries += 1
                delay = 2 ** retries
                require(time.time() + delay < deadline - UPLOAD_RESERVE_SECONDS, "Upload retry budget exhausted")
                time.sleep(delay)
                reconcile = True


def execute(api, plan, stage, key, directory, deadline):
    def remaining(reserve=0):
        seconds = int(deadline - time.time()) - reserve
        require(seconds > 0, "Pilot time budget exhausted")
        return seconds

    synthetic_only = synthetic_proof_mode(plan)
    pod_id = None
    with tempfile.TemporaryDirectory(prefix="smoke-host-key-", dir=directory) as temporary:
        host_key = Path(temporary) / "host"
        command(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(host_key)], "Ephemeral host key")
        host_public = public_key(Path(str(host_key) + ".pub").read_text())
        data = {**plan["pod"], "name": plan["name"], "entrypoint": ["/bin/sh", "-ec"],
                "cmd": [shell_script("pod-bootstrap.sh")], "env": {
                    "PILOT_USER_PUBLIC_KEY": plan["artifacts"]["userPublicKey"],
                    "PILOT_HOST_KEY_B64": base64.b64encode(host_key.read_bytes()).decode(),
                    "PILOT_EGRESS_B64": base64.b64encode((HERE / "deny_egress.py").read_bytes()).decode(),
                    "PILOT_CUDA_TRACE": "1" if plan.get("cudaOnly") else "0",
                }}
        # Exactly one POST. A lost response goes directly to reconciliation.
        remaining(600)
        save_json(directory / "create-attempt.json", {"startedAt": time.time()}, exclusive=True)
        try:
            created = api.request("POST", "/pods", data)
        except ApiStatus:
            raise
        except Stop as error:
            raise CreateOutcomeUnknown(str(error)) from None
        if not (isinstance(created, dict) and created.get("name") == plan["name"]
                and isinstance(created.get("id"), str) and re.fullmatch(POD_ID, created["id"])):
            raise CreateOutcomeUnknown("Pod creation response uncertain")
        pod_id = created["id"]
        save_json(directory / "pod.json", {"podId": pod_id}, exclusive=True)
        if created.get("cost") is not None:
            check_hourly_rate(created, plan)
    print(f"Pod {pod_id} created; cleanup watchdog armed", flush=True)
    known = directory / "known_hosts"
    boot_deadline = min(deadline - 600, time.time() + 360)
    while time.time() < boot_deadline:
        pod = api.get(pod_id)
        require(pod is not None and identity_matches(pod, plan["name"], pod_id),
                "Provisioned Pod could not be identified")
        if pod.get("status") in ("PROVISIONING", "STARTING") and not pod.get("dataCenterId"):
            if pod.get("cost") is not None:
                check_hourly_rate(pod, plan)
            time.sleep(4)
            continue
        hourly = check_pod(pod, plan)
        endpoint = ssh_endpoint(pod)
        if endpoint:
            address, port = endpoint
            host = address if port == 22 else f"[{address}]:{port}"
            known.write_text(f"{host} {host_public}\n", encoding="ascii")
            config = "NUL" if os.name == "nt" else "/dev/null"
            options = ["-F", config, "-i", str(key), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
                       "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlgorithms=ssh-ed25519",
                       "-o", "GlobalKnownHostsFile=none", "-o", f'UserKnownHostsFile="{known}"',
                       "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=10",
                       "-o", "ServerAliveCountMax=2"]
            target = f"pilot@{address}"
            ssh = ["ssh", *options, "-T", "-p", str(port), target]
            try:
                # Retry connection readiness only; security/bootstrap gates below run once.
                command([*ssh, "true"], "Pinned SSH readiness", timeout=12)
            except HostKeyMismatch:
                raise
            except Stop:
                time.sleep(4)
                continue
            break
        time.sleep(4)
    else:
        raise Stop("Pinned direct SSH was unavailable within the boot deadline")

    output = command([*ssh, "/bin/sh -s"], "GPU and kernel egress preflight",
                     timeout=min(30, remaining(600)), input=shell_script("pod-preflight.sh").encode())
    require(output.decode().strip().endswith("egress-probe-ok"), "Egress probe result missing")
    unix_create = plan.get("cudaUnixCreate", False)
    if unix_create:
        require(plan.get("cudaOnly") is True, "Experimental policy requires CUDA-only mode")
        result = command([*ssh, "/usr/bin/python3 -I /opt/slipupclipz-smoke/deny_egress.py --unix-create --probe"],
                         "Experimental egress preflight", timeout=min(15, remaining(600)))
        require(result.strip() == b"egress-probe-ok", "Experimental egress probe result missing")
    cuda = early_cuda_preflight(directory, ssh, lambda: min(35, remaining(600)), stage,
                                trace=plan.get("cudaOnly", False), unix_create=unix_create,
                                synthetic_only=synthetic_only)
    if plan.get("cudaOnly"):
        return {"podId": pod_id, "dataCenterId": pod["dataCenterId"], "hourlyRateUsd": hourly, "cuda": cuda}
    print("Pinned SSH, host preflight and early CUDA checks passed; transferring reviewed inputs", flush=True)
    scp = ["scp", *options, "-P", str(port)]
    original_start = pod.get("startedAt")

    def record(name, event, offset, started, status=None):
        row = {"artifact": name, "event": event, "bytes": offset, "exitCode": status,
               "elapsedSeconds": round(time.monotonic() - started, 3)}
        try:
            with (directory / "upload-diagnostics.jsonl").open("a", encoding="utf-8") as log:
                log.write(json.dumps(row) + "\n")
        except OSError:
            print("Could not save upload diagnostics", file=sys.stderr, flush=True)

    def check_upload_health():
        remaining(UPLOAD_RESERVE_SECONDS + 15)
        current = api.get(pod_id)
        require(current is not None and identity_matches(current, plan["name"], pod_id)
                and current.get("status") == "RUNNING" and current.get("startedAt") == original_start
                and ssh_endpoint(current) == endpoint, "Upload Pod stopped, restarted, or changed its SSH endpoint")
        check_pod(current, plan)
        record("pod", "running_same_identity", None, upload_started)

    upload_started = time.monotonic()
    for name, digest in ((BUNDLE, BUNDLE_HASH), ("qwen-model.tar", plan["artifacts"]["modelArchiveSha256"])):
        try:
            upload_archive(ssh, stage / name, name, digest, deadline, check_upload_health, record)
        except Stop:
            record(name, "upload_failed", None, upload_started)
            raise
    check_upload_health()
    stage_name = "Synthetic proof inference" if synthetic_only else "Isolated inference"
    print(f"Running {stage_name}", flush=True)
    launch = ("/usr/bin/env -i HOME=/home/pilot PATH=/usr/bin:/bin "
              "/usr/bin/python3 -I /opt/slipupclipz-smoke/deny_egress.py -- /bin/sh -s")
    if synthetic_only:
        launch = ("/usr/bin/env -i HOME=/home/pilot PATH=/usr/bin:/bin "
                  "HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 /bin/sh -s")
    hardware = {"gpu": GPU, "datacenter": pod["dataCenterId"],
                "allocatedRamGb": pod["gpu"]["memory"], "allocatedVcpu": pod["gpu"]["vcpuCount"],
                "inferenceNetworkPolicy": "synthetic_proof_no_kernel_egress_guarantee" if synthetic_only else "seccomp"}
    observed = re.search(rb"(?m)^hardware ([0-9]{3}\.[0-9]{1,3}(?:\.[0-9]{1,3})?)"
                         rb" ([0-9]{4,6}) ([0-9]{1,5}) ([0-9]{1,12})$", output)
    if observed:
        hardware.update(driver=observed[1].decode("ascii"), vramMiB=int(observed[2]),
                        visibleCpuCount=int(observed[3]), hostRamKiB=int(observed[4]))
    started = time.monotonic()
    failure = None
    try:
        receipt = command([*ssh, launch], stage_name, timeout=remaining(60),
                input=("set -eu\numask 077\ntest \"$(id -un)\" = pilot\nulimit -c 0\ncd /pilot\ncat > cuda-probe.py <<'CUDA_PROBE'\n"
                       + shell_script("cuda-probe.py") + "\nCUDA_PROBE\n"
                       + shell_script("pod-inference.sh")).encode())
    except (Stop, KeyboardInterrupt) as error:
        failure = error
        raise
    finally:
        save_execution_diagnostics(directory, ssh, hardware, deadline, started, failure)
    pid, result = parse_worker_receipt(receipt)
    audio = retrieve_wav(directory, scp, target, result["output_sha256"], min(25, remaining()))
    command([*ssh, f"test ! -e /proc/{pid}"], "Worker exit verification", timeout=min(20, remaining()))
    log = directory / "attempt-1.log"
    log_budget = min(10, int(deadline - time.time()) - 15)
    log_status = "skipped_deadline"
    if log_budget > 0:
        try:
            command([*scp, f"{target}:/pilot/private/attempt-1.log", str(log)],
                    "Optional log retrieval", timeout=log_budget)
            log_status = "saved" if log.is_file() else "unavailable"
        except CommandFailure as error:
            log.unlink(missing_ok=True)
            log_status = error.outcome
    return {"podId": pod_id, "dataCenterId": pod["dataCenterId"],
            "hourlyRateUsd": hourly, "workerExited": True,
            "result": result, "audio": audio, "logRetrieval": log_status, "listeningCheck": "pending",
            "inferenceNetworkPolicy": hardware["inferenceNetworkPolicy"]}


def run(plan, stage, key, directory, api, execute_pilot=execute, arm=start_watchdog):
    require(api.get(PREVIOUS_POD) is None, "Previous smoke Pod still exists; finish teardown first")
    require(not any(p.get("id") == PREVIOUS_POD or str(p.get("name", "")).startswith(PREFIX)
                    for p in api.list_pods()),
            "Another smoke Pod exists; finish its teardown first")
    start = time.time()
    save_json(directory / "intent.json", {"name": plan["name"], "start": start}, exclusive=True)
    arm(directory, api.key)
    execution_failed = True
    try:
        result = execute_pilot(api, plan, stage, key, directory, start + RUN_SECONDS)
        execution_failed = False
        return result
    except Stop as error:
        print(f"Pilot execution stopped: {error}", file=sys.stderr, flush=True)
        if isinstance(error, (ApiStatus, CreateOutcomeUnknown)):
            diagnostic = {"method": "POST", "status": None, "category": "create_outcome_unknown", "requestId": None}
            if isinstance(error, ApiStatus):
                diagnostic = {"method": error.method, "status": error.status,
                              "category": error.category, "requestId": error.request_id}
            try:
                save_json(directory / "provider-error.json", diagnostic, exclusive=True)
            except OSError:
                print("Could not save the sanitized provider error", file=sys.stderr, flush=True)
        raise
    except Exception as error:
        print(f"Pilot execution failed ({type(error).__name__})", file=sys.stderr, flush=True)
        raise
    finally:
        # The watchdog remains armed if this process is interrupted during cleanup.
        pod_id = recorded_pod_id(directory)
        # Reconcile an ambiguous create promptly. The watchdog checks again at
        # the hard deadline even if the allocation is still invisible now.
        try:
            terminated = terminate(api, plan["name"], pod_id, min(start + CLEANUP_SECONDS, time.time() + 90))
            save_json(directory / "terminated.json", {"podId": terminated, "verified": True})
            print(f"Runpod verified Pod {terminated} absent", flush=True)
        except Stop as error:
            print(f"Pilot cleanup: {error}", file=sys.stderr, flush=True)
            if not execution_failed:
                raise
        except Exception as error:
            print(f"Pilot cleanup failed ({type(error).__name__}); check the Runpod console now",
                  file=sys.stderr, flush=True)
            if not execution_failed:
                raise


def synthetic_proof_mode(plan):
    enabled = plan.get("syntheticProofWithoutSeccomp", False)
    require(type(enabled) is bool, "Invalid synthetic proof mode")
    require(not enabled or not (plan.get("cudaOnly") or plan.get("cudaUnixCreate")),
            "Synthetic proof mode cannot be combined with CUDA-only experiments")
    require(plan.get("syntheticInputs") == (SYNTHETIC_INPUTS if enabled else None),
            "Synthetic proof inputs do not match the pinned fixture")
    return enabled


def verify_plan(plan, approval, stage, key, artifacts, *, for_run=False, confirm_autopay_off=False):
    require(approval == plan_digest(plan), "Explicit approval must match the reviewed plan SHA-256")
    require(0 <= time.time() - plan["reviewedAt"] <= 1800, "Checkout plan expired; refresh the quote")
    require(plan["pod"] == pod_spec(plan.get("region")), "Pod settings changed")
    synthetic_proof_mode(plan)
    require(type(plan.get("cudaOnly", False)) is bool, "Invalid CUDA-only mode")
    require(type(plan.get("cudaUnixCreate", False)) is bool
            and (not plan.get("cudaUnixCreate") or plan.get("cudaOnly") is True),
            "Experimental policy requires CUDA-only mode")
    country = plan.get("catalogCountry")
    require(country is None or (isinstance(country, str) and re.fullmatch(r"[A-Z]{2}", country)
                                and plan["region"] != "ANY"), "Invalid regional catalog scope")
    require(plan.get("limits") == PILOT_LIMITS, "Pilot cleanup or top-up limits changed")
    require(0 < plan["quotedHourlyUsd"] <= plan["maxHourlyUsd"] <= MAX_HOURLY_USD
            and plan["maxHourlyUsd"] <= plan["confirmedBalanceUsd"]
            and math.isfinite(plan["confirmedBalanceUsd"])
            and plan["fundingTotalUsd"] == 10,
            "Plan violates the approved pilot funding policy")
    if for_run:
        require(plan["autoPayDisabled"] is True or confirm_autopay_off,
                "Operator must confirm Runpod auto-pay is off before provisioning")
    require(plan["stage"] == str(stage) and plan["key"] == str(key)
            and plan["artifacts"] == artifacts, "Approved local artifact settings changed")
    require(plan["sources"] == {name: sha256(HERE / name) for name in SOURCES}, "Reviewed runner changed")


def verify_checkout(plan, checkout):
    require(checkout["previousPodAbsent"] and not any(checkout[field] for field in (
        "podCount", "queuedPodCount", "networkVolumeCount", "globalVolumeCount"
    )), "Runpod inventory is not empty; reconcile it before provisioning")
    require((checkout["catalogMinRamGb"] or 0) >= 35 and (checkout["catalogMinVcpu"] or 0) >= 4
            and (checkout["catalogVramGb"] or 0) >= 24
            and any(plan["region"] in ("ANY", candidate["id"]) for candidate in checkout["datacenterCandidates"]),
            "Current catalog does not confirm the approved GPU allocation")
    compute = checkout["secureCatalogHourlyUsd"]
    require(compute is not None and compute + DISK_HOURLY_USD <= plan["maxHourlyUsd"],
            "Current catalog rate exceeds approval or is unavailable")
    balance = checkout["balanceUsd"]
    require(balance is None or balance >= plan["maxHourlyUsd"], "Runpod balance is below one hour of the approved rate")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    local = sub.add_parser("prepare", help="Verify and stage existing artifacts locally")
    local.add_argument("--stage", type=Path, default=STAGE)
    local.add_argument("--key", type=Path)
    make = sub.add_parser("plan", help="Record a current quote and display a single-run approval digest")
    make.add_argument("--stage", type=Path, default=STAGE)
    make.add_argument("--key", type=Path)
    make.add_argument("--region", required=True, help="Datacenter ID or ANY for Secure Cloud Any Region")
    make.add_argument("--country", help="Two-letter catalog country for an exact datacenter plan")
    make.add_argument("--cuda-only", action="store_true", help="Probe CUDA and terminate before artifact upload")
    make.add_argument("--cuda-unix-create", action="store_true", help="Allow only AF_UNIX socket creation in a CUDA-only probe")
    make.add_argument("--synthetic-proof-without-seccomp", action="store_true",
                      help="Run one pinned synthetic proof with no kernel egress guarantee")
    make.add_argument("--quoted-hourly", required=True, type=float)
    make.add_argument("--max-hourly", required=True, type=float)
    make.add_argument("--confirmed-balance", required=True, type=float)
    make.add_argument("--confirmed-10-funded-no-autopay", action="store_true",
                      help="Record confirmation that the prepaid account has auto-pay off")
    live = sub.add_parser("run", help="Provision exactly one Pod for an explicitly approved plan")
    live.add_argument("plan", type=Path)
    live.add_argument("--approve", required=True)
    live.add_argument("--confirm-autopay-off", action="store_true",
                      help="Confirm a fresh billing-console check when auto-pay was pending in the plan")
    verify = sub.add_parser("verify-absent", help="Read-only lookup by Pod ID")
    verify.add_argument("pod_id")
    checkout = sub.add_parser("checkout-preflight", help="Read-only inventory, balance and catalog checks")
    checkout.add_argument("--country", help="Two-letter catalog country")
    recover = sub.add_parser("recover", help="Verify or complete termination of an interrupted approved run")
    recover.add_argument("plan", type=Path)
    guard = sub.add_parser("_watchdog", help=argparse.SUPPRESS)
    guard.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.mode == "_watchdog":
        watchdog(args.directory, sys.stdin.readline().strip())
        return
    if args.mode == "verify-absent":
        api = Runpod(local_api_key())
        require(api.get(args.pod_id) is None and not any(p.get("id") == args.pod_id for p in api.list_pods()),
                "Pod still exists; check the console")
        print(f"Runpod verified Pod {args.pod_id} absent")
        return
    if args.mode == "checkout-preflight":
        print(json.dumps(Runpod(local_api_key()).checkout_preflight(args.country), indent=2))
        return
    if args.mode in ("prepare", "plan"):
        stage = args.stage.resolve(strict=True)
        key = (args.key or stage / "pilot-wm2se5lbs3z2dg").resolve(strict=True)
        artifacts = prepare(stage, key)
        cuda_runtime_bytes(stage)
        if args.mode == "prepare":
            print(json.dumps({"localPreflight": "passed", **artifacts}))
            return
        name = PREFIX + uuid.uuid4().hex[:16]
        plan = {"name": name, "stage": str(stage), "key": str(key), "reviewedAt": time.time(),
                "quotedHourlyUsd": args.quoted_hourly, "maxHourlyUsd": args.max_hourly,
                "confirmedBalanceUsd": args.confirmed_balance,
                "fundingTotalUsd": 10, "autoPayDisabled": True if args.confirmed_10_funded_no_autopay else None,
                "limits": PILOT_LIMITS, "catalogCountry": args.country,
                "region": args.region, "pod": pod_spec(args.region), "cudaOnly": args.cuda_only,
                "cudaUnixCreate": args.cuda_unix_create,
                "syntheticProofWithoutSeccomp": args.synthetic_proof_without_seccomp,
                "syntheticInputs": SYNTHETIC_INPUTS if args.synthetic_proof_without_seccomp else None,
                "artifacts": artifacts, "sources": {name: sha256(HERE / name) for name in SOURCES}}
        digest = plan_digest(plan)
        verify_plan(plan, digest, stage, key, artifacts)
        directory = stage / name
        directory.mkdir(mode=0o700)
        path = directory / "plan.json"
        save_json(path, plan, exclusive=True)
        print(json.dumps({"path": str(path), "approvalSha256": digest, "plan": plan}, indent=2))
        return
    plan = read_json(args.plan)
    if args.mode == "run":
        require(args.approve == plan_digest(plan), "Explicit approval must match the reviewed plan SHA-256")
    require(re.fullmatch(PREFIX + r"[a-f0-9]{16}", plan["name"]), "Invalid pilot name")
    stage, key = Path(plan["stage"]), Path(plan["key"])
    directory = args.plan.resolve().parent
    require(directory == stage / plan["name"], "Plan must be in its original private run directory")
    if args.mode == "recover":
        require(read_json(directory / "intent.json")["name"] == plan["name"],
                "Recovery requires this run's existing provisioning intent")
        api = Runpod(local_api_key())
        pod_id = recorded_pod_id(directory)
        verified = terminate(api, plan["name"], pod_id, time.time() + 90)
        if not verified_termination(directory):
            save_json(directory / "terminated.json", {"podId": verified, "verified": True})
        print(f"Runpod verified Pod {verified} absent")
        return
    require(not (directory / "intent.json").exists(), "Plan already used; never retry provisioning")
    api = Runpod(local_api_key())
    verify_plan(plan, args.approve, stage, key, prepare(stage, key), for_run=True,
                confirm_autopay_off=args.confirm_autopay_off)
    verify_checkout(plan, api.checkout_preflight(plan.get("catalogCountry")))
    # SIGINT and SIGTERM follow the same cleanup path.
    def interrupted(_signum, _frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupted)
    report = run(plan, stage, key, directory, api)
    report["termination"] = read_json(directory / "terminated.json")
    save_json(directory / "report.json", report, exclusive=True)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Stop as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("Pilot interrupted; inspect termination status and watchdog log", file=sys.stderr)
        sys.exit(130)
    except Exception as error:
        # Never dump HTTP bodies, environment variables, or command arguments.
        print(f"Pilot failed ({type(error).__name__}); inspect termination status", file=sys.stderr)
        sys.exit(1)
