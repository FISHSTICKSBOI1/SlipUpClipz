"""Report Linux host capabilities without processing audio or starting inference.

Recovered from the probe image layer (sha256:0d49ea5f...) and extended with the redacted
Salad workload-identity diagnostic (salad_identity_probe.py). Prints two JSON lines and exits 78
without ever signalling readiness.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def compute_inventory_available():
    executable = shutil.which("nvidia-smi")
    if not executable:
        return False
    try:
        result = subprocess.run(
            [executable, "--query-compute-apps=pid,used_gpu_memory", "--format=csv,noheader,nounits"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=4, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def observe():
    cgroup = Path("/sys/fs/cgroup")
    mounts = Path("/proc/self/mountinfo")
    try:
        unified = any(" - cgroup2 " in entry for entry in mounts.read_text().splitlines())
    except OSError:
        unified = False
    return {
        "purpose": "host_preflight_only",
        "non_root": hasattr(os, "geteuid") and os.geteuid() != 0,
        "cgroup_v2_visible": unified and (cgroup / "cgroup.controllers").is_file(),
        "cgroup_root_writable_by_probe": unified and os.access(cgroup, os.W_OK),
        "instance_compute_inventory_available": compute_inventory_available(),
        "independent_execution_fencing_verified": False,
    }


def identity():
    # Separate module so a failure there never hides the capability line above.
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import salad_identity_probe
    except Exception:
        return {"error": "identity_probe_unavailable"}
    try:
        return json.loads(salad_identity_probe.probe())
    except salad_identity_probe.ProbeError as error:
        return {"error": str(error)}  # fixed diagnostic code only
    except Exception:
        return {"error": "identity_probe_failed"}


if __name__ == "__main__":
    print(json.dumps(observe(), sort_keys=True), flush=True)
    print(json.dumps({"salad_identity": identity()}, sort_keys=True), flush=True)
    # No worker routes, credentials or readiness signal belong to this image.
    sys.exit(78)
