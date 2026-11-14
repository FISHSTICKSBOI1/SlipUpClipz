import base64
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
from urllib.error import HTTPError
from unittest.mock import patch
import wave

import runpod_smoke as smoke


class FakeRunpod:
    key = "test-only"

    def __init__(self):
        self.pod = None
        self.calls = []
        self.lose_create_response = False

    def get(self, pod_id):
        return self.pod if self.pod and self.pod["id"] == pod_id else None

    def list_pods(self):
        return [self.pod] if self.pod else []

    def request(self, method, path, data=None):
        self.calls.append((method, path))
        if method == "POST":
            self.pod = {
                "id": "fakepod123", "name": data["name"], "image": data["image"],
                "dataCenterId": next(iter(data["dataCenterIds"]), "US-IL-1"), "cloud": "SECURE", "status": "RUNNING",
                "gpu": {"id": smoke.GPU, "count": 1, "memory": 61, "vcpuCount": 16},
                "disk": 30, "mounts": {}, "ports": ["22/tcp"], "cost": 0.89,
                "globalNetworking": {"enabled": False},
                "ssh": {"direct": {"host": "93.184.216.34", "port": 2222}},
            }
            if self.lose_create_response:
                raise smoke.Stop("create response lost")
            return self.pod
        if method == "DELETE" and self.pod and path == "/pods/" + self.pod["id"]:
            self.pod = None
            return None
        raise AssertionError((method, path))


class RunpodSmokeTests(unittest.TestCase):
    def setUp(self):
        self.plan = {"name": "slipupclipz-qwen-smoke-1234567890123456",
                     "pod": smoke.pod_spec("US-WA-1"), "maxHourlyUsd": 1,
                     "artifacts": {"userPublicKey": "ssh-ed25519 AAAA", "modelArchiveSha256": "a" * 64}}
        self.api = FakeRunpod()
        self.commands = []
        self.fail_preflight = False
        self.wrong_host_key = False
        self.execution_failure = None
        self.early_cuda_failure = False
        self.upload_pod_change = None
        self.diagnostic_output = b""
        self.log_failure = None
        self.missing_wav = False
        self.corrupt_wav = False
        self.watchdog_armed = False
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def fake_command(self, args, stage, **_kwargs):
        self.commands.append(stage)
        if stage == "Pinned SSH readiness":
            self.assertIn("StrictHostKeyChecking=yes", args)
            self.assertIn("HostKeyAlgorithms=ssh-ed25519", args)
            self.assertIn("GlobalKnownHostsFile=none", args)
            self.assertEqual((self.dir / "known_hosts").read_text(), "[93.184.216.34]:2222 ssh-ed25519 AAAA\n")
            if self.wrong_host_key:
                raise smoke.HostKeyMismatch("SSH host key did not match the pinned identity")
        if stage == "Ephemeral host key":
            Path(args[-1]).write_bytes(b"test-only")
            Path(args[-1] + ".pub").write_text("ssh-ed25519 AAAA test\n")
        if stage == "GPU and kernel egress preflight":
            if self.fail_preflight:
                raise smoke.Stop("egress unavailable")
            return b"hardware 595.91.07 24564 16 62914560\negress-probe-ok\n"
        if stage == "Early CUDA runtime transfer":
            return b""
        if stage == "Experimental egress preflight":
            self.assertIn("--unix-create --probe", args[-1])
            return b"egress-probe-ok\n"
        if stage.startswith("Early CUDA "):
            if stage.endswith("isolated") and self.plan.get("cudaUnixCreate"):
                self.assertIn("--unix-create --", args[-1])
            if stage.endswith("isolated") and self.early_cuda_failure:
                return b"driver_probe=fail\ndriver_init_code=999\nLD_LIBRARY_PATH=secret\n"
            return b"driver_probe=pass\nruntime_probe=pass\ntorch_probe=unavailable\n"
        if stage in ("Isolated inference", "Synthetic proof inference"):
            self.assertIn("/usr/bin/env -i HOME=/home/pilot PATH=/usr/bin:/bin", args[-1])
            if stage == "Synthetic proof inference":
                self.assertNotIn("deny_egress.py", args[-1])
                self.assertIn("HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1", args[-1])
                script = _kwargs["input"]
                self.assertIn(b'test "$(id -un)" = pilot', script)
                self.assertIn(b"/pilot/reference.espeak-ng.wav", script)
                self.assertIn(smoke.REF_HASH.encode(), script)
            else:
                self.assertIn("deny_egress.py", args[-1])
            if self.execution_failure:
                raise self.execution_failure
            with wave.open(str(self.dir / "mock.wav"), "wb") as wav:
                wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
                wav.writeframes(b"\x00\x00" * 7200)
            digest = hashlib.sha256((self.dir / "mock.wav").read_bytes()).hexdigest()
            revision = smoke.read_json(smoke.HERE / "model-manifest.json")["revision"]
            rows = [{"status": "started", "pid": 47, "revision": revision},
                    {"status": "generated", "revision": revision, "output_sha256": digest,
                     "sampling": {"temperature": 1.05, "subtalker_temperature": 1.05}}]
            return "\n".join(map(json.dumps, rows)).encode()
        if stage == "Execution diagnostics":
            self.assertLessEqual(_kwargs["timeout"], 8)
            if isinstance(self.diagnostic_output, Exception):
                raise self.diagnostic_output
            return self.diagnostic_output
        if stage == "WAV retrieval":
            self.assertTrue(args[-2].endswith(":/pilot/private/attempt-1/output.wav"))
            if self.missing_wav:
                raise smoke.CommandFailure(stage, status=1, outcome="exit")
            original = (self.dir / "mock.wav").read_bytes()
            Path(args[-1]).write_bytes(original[:-1] + b"x" if self.corrupt_wav else original)
        if stage == "Optional log retrieval":
            self.assertTrue(args[-2].endswith(":/pilot/private/attempt-1.log"))
            self.assertTrue((self.dir / "qwen-smoke-attempt-1.wav").is_file())
            if self.log_failure:
                raise self.log_failure
            Path(args[-1]).write_text("test log")
        return b""

    def arm(self, directory, _key):
        self.assertTrue((directory / "intent.json").exists())
        self.assertIsNone(self.api.pod)
        self.watchdog_armed = True

    def launch(self):
        def upload(_ssh, _path, _name, _digest, _deadline, check_health, _record):
            self.commands.append("Artifact transfer")
            self.assertEqual(_path, self.dir / _name)
            self.assertIn(_name, (smoke.BUNDLE, "qwen-model.tar"))
            if self.upload_pod_change:
                self.api.pod.update(self.upload_pod_change)
            check_health()
        with patch.object(smoke, "command", side_effect=self.fake_command), patch.object(smoke.time, "sleep"), \
                patch.object(smoke, "cuda_runtime_bytes", return_value=b"mock library"), \
                patch.object(smoke, "upload_archive", side_effect=upload):
            return smoke.run(self.plan, self.dir, self.dir / "key", self.dir, self.api, arm=self.arm)

    def test_success_runs_once_and_verifies_termination(self):
        result = self.launch()
        self.assertTrue(self.watchdog_armed)
        self.assertTrue(result["workerExited"])
        self.assertEqual(result["logRetrieval"], "saved")
        audio = result["audio"]
        self.assertEqual(audio, {"filename": "qwen-smoke-attempt-1.wav", "encoding": "mono PCM16 WAV",
                                "sampleRateHz": 24000, "durationSeconds": 0.3, "sizeBytes": 14444,
                                "sha256": smoke.sha256(self.dir / "mock.wav")})
        self.assertEqual(result["dataCenterId"], "US-WA-1")
        self.assertEqual(self.commands.count("Isolated inference"), 1)
        self.assertEqual(self.api.calls, [("POST", "/pods"), ("DELETE", "/pods/fakepod123")])
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_missing_log_preserves_verified_wav(self):
        self.log_failure = smoke.CommandFailure("Optional log retrieval", status=1, outcome="exit")
        result = self.launch()
        self.assertEqual(result["logRetrieval"], "exit")
        self.assertTrue((self.dir / result["audio"]["filename"]).is_file())
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_log_timeout_preserves_verified_wav(self):
        self.log_failure = smoke.CommandFailure("Optional log retrieval", outcome="timeout")
        result = self.launch()
        self.assertEqual(result["logRetrieval"], "timeout")
        self.assertTrue((self.dir / result["audio"]["filename"]).is_file())
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_missing_wav_fails_and_still_verifies_termination(self):
        self.missing_wav = True
        with self.assertRaisesRegex(smoke.Stop, "WAV retrieval failed"):
            self.launch()
        self.assertFalse((self.dir / "qwen-smoke-attempt-1.wav").exists())
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_checksum_mismatch_does_not_publish_wav(self):
        self.corrupt_wav = True
        with self.assertRaisesRegex(smoke.Stop, "Output SHA-256 mismatch"):
            self.launch()
        self.assertFalse(list(self.dir.glob("qwen-smoke-attempt-1.wav*")))
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_matching_checksum_cannot_pass_truncated_wav(self):
        data = BytesIO()
        with wave.open(data, "wb") as wav:
            wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
            wav.writeframes(b"\x00\x00" * 8000)
        truncated = data.getvalue()[:-100]

        def download(args, _stage, **_kwargs):
            Path(args[-1]).write_bytes(truncated)

        with patch.object(smoke, "command", side_effect=download):
            with self.assertRaisesRegex(smoke.Stop, "Truncated output WAV"):
                smoke.retrieve_wav(self.dir, ["scp"], "pilot@test", hashlib.sha256(truncated).hexdigest(), 25)
        self.assertFalse(list(self.dir.glob("qwen-smoke-attempt-1.wav*")))

    def test_synthetic_proof_runs_only_pinned_job_and_verifies_termination(self):
        self.plan.update(syntheticProofWithoutSeccomp=True, syntheticInputs=smoke.SYNTHETIC_INPUTS.copy())
        result = self.launch()
        self.assertEqual(result["inferenceNetworkPolicy"], "synthetic_proof_no_kernel_egress_guarantee")
        self.assertEqual(self.commands.count("Synthetic proof inference"), 1)
        self.assertNotIn("Isolated inference", self.commands)
        self.assertNotIn("Early CUDA isolated", self.commands)
        self.assertIn("GPU and kernel egress preflight", self.commands)
        self.assertTrue(self.watchdog_armed)
        self.assertEqual(self.api.calls, [("POST", "/pods"), ("DELETE", "/pods/fakepod123")])

    def test_synthetic_proof_rejects_substituted_inputs_and_implicit_modes(self):
        for fields in ({"syntheticInputs": {**smoke.SYNTHETIC_INPUTS, "prompt": "different"}},
                       {"syntheticInputs": {**smoke.SYNTHETIC_INPUTS, "referenceSha256": "0" * 64}},
                       {"syntheticProofWithoutSeccomp": "true"}, {"cudaOnly": True}, {"cudaUnixCreate": True}):
            with self.subTest(fields=fields):
                plan = {**self.plan, "syntheticProofWithoutSeccomp": True,
                        "syntheticInputs": smoke.SYNTHETIC_INPUTS.copy(), **fields}
                with self.assertRaises(smoke.Stop):
                    smoke.synthetic_proof_mode(plan)
        self.assertFalse(smoke.synthetic_proof_mode(self.plan))

    def test_early_cuda_failure_saves_sanitized_comparison_and_prevents_upload(self):
        self.early_cuda_failure = True
        with self.assertRaisesRegex(smoke.Stop, "Early CUDA probe failed"):
            self.launch()
        report = smoke.read_json(self.dir / "early-cuda.json")
        self.assertEqual(report["baseline"]["driver_probe"], "pass")
        self.assertEqual(report["isolated"], {"driver_probe": "fail", "driver_init_code": "999"})
        self.assertNotIn("Artifact transfer", self.commands)
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_cuda_only_terminates_without_bulk_upload_or_inference(self):
        self.plan["cudaOnly"] = True
        result = self.launch()
        self.assertEqual(result["cuda"]["isolated"]["torch_probe"], "unavailable")
        self.assertNotIn("Artifact transfer", self.commands)
        self.assertNotIn("Isolated inference", self.commands)
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_unix_creation_experiment_is_cuda_only_and_checks_egress_first(self):
        self.plan["cudaUnixCreate"] = True
        with self.assertRaisesRegex(smoke.Stop, "requires CUDA-only"):
            self.launch()
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])
        self.assertNotIn("Early CUDA runtime transfer", self.commands)

        with tempfile.TemporaryDirectory() as directory:
            self.dir = Path(directory)
            self.commands.clear()
            self.plan["cudaOnly"] = True
            self.launch()
            self.assertLess(self.commands.index("Experimental egress preflight"),
                            self.commands.index("Early CUDA isolated"))
            self.assertNotIn("Artifact transfer", self.commands)
            self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_cuda_trace_saves_only_allowlisted_syscall_metadata(self):
        raw = (b'123 socket(AF_UNIX, SOCK_STREAM, 0) = 4<UNIX-STREAM:[1234]>\n'
               b'123 bind(4, {sa_family=AF_UNIX, sun_path=@"private-token"}, 16) = 0\n'
               b'123 bind(4, {sa_family=AF_UNIX}, 2) = -1 EPERM (Operation not permitted)\n'
               b'123 connect(4, {sa_family=AF_UNIX, sun_path="/private-token"}, 20) = -1 EACCES (Permission denied)\n'
               b'123 setsockopt(4<UNIX-STREAM:[1234,"private-token"]>, SOL_SOCKET, SO_PASSCRED, [1], 4) = 0\n'
               b'123 setsockopt(4, SOL_SOCKET, private-token, [1], 4) = -1 EPERM (Operation not permitted)\n'
               b'123 write(1, "private-token", 13) = -1 EPERM (Operation not permitted)\n')
        events = smoke.cuda_trace_observations(raw)
        summary = json.dumps({"exitCode": 1, "events": events}).encode()
        with patch.object(smoke, "command", return_value=summary) as remote:
            smoke.trace_cuda(self.dir, ["ssh"], lambda: 35,
                             {"baseline": "baseline-command", "isolated": "isolated-command"}, b"probe")
        report = smoke.read_json(self.dir / "cuda-syscalls.json")
        self.assertEqual(report["isolated"]["events"], [
            {"syscall": "bind", "errno": None, "family": "AF_UNIX", "addressClass": "abstract"},
            {"syscall": "bind", "errno": "EPERM", "family": "AF_UNIX", "addressClass": "family_only"},
            {"syscall": "connect", "errno": "EACCES", "family": "AF_UNIX", "addressClass": "pathname"},
            {"syscall": "setsockopt", "errno": None, "family": "AF_UNIX", "level": "SOL_SOCKET", "option": "SO_PASSCRED"},
            {"syscall": "setsockopt", "errno": "EPERM", "family": None, "level": "SOL_SOCKET", "option": "unknown"},
            {"syscall": "socket", "errno": None, "family": "AF_UNIX"},
        ])
        self.assertNotIn("private-token", json.dumps(report))
        self.assertEqual(remote.call_count, 2)
        self.assertTrue(all(call.kwargs["timeout"] == 12 for call in remote.call_args_list))
        self.assertTrue(all("TRACE_PARSER" in call.args[0][-1] and "status=failed" not in call.args[0][-1]
                            for call in remote.call_args_list))

    @unittest.skipIf(os.name == "nt", "requires the Linux trace shell")
    def test_cuda_trace_remote_shell_redacts_and_cleans_up(self):
        fake_strace = self.dir / "strace"
        fake_strace.write_text("""#!/bin/sh
while [ "$1" != -o ]; do shift; done
shift
if [ "$2" = baseline ]; then
    printf '%s\\n' 'bind(4<UNIX-DGRAM:[123]>, {sa_family=AF_UNIX, sun_path=@"secret"}, 9) = 0' > "$1"
    exit 0
fi
printf '%s\\n' 'setsockopt(4<UNIX-DGRAM:[123]>, SOL_SOCKET, SO_PASSCRED, [1], 4) = -1 EPERM (Operation not permitted)' > "$1"
exit 1
""")
        fake_strace.chmod(0o700)
        actual_command = smoke.command

        def remote(args, stage, **kwargs):
            script = args[-1].replace("/usr/bin/strace", str(fake_strace)).replace("/pilot/cuda-preflight", str(self.dir))
            return actual_command(["/bin/sh", "-c", script], stage, **kwargs)

        with patch.object(smoke, "command", side_effect=remote):
            smoke.trace_cuda(self.dir, ["ssh"], lambda: 30, {"baseline": "baseline", "isolated": "isolated"}, b"")
        report = smoke.read_json(self.dir / "cuda-syscalls.json")
        self.assertEqual(report["baseline"]["events"][0]["addressClass"], "abstract")
        self.assertEqual(report["isolated"]["events"][0]["option"], "SO_PASSCRED")
        self.assertNotIn("secret", json.dumps(report))
        self.assertEqual(list(self.dir.glob("trace.*")), [])

    def test_egress_failure_prevents_upload_and_deletes(self):
        self.fail_preflight = True
        with self.assertRaisesRegex(smoke.Stop, "egress unavailable"):
            self.launch()
        self.assertNotIn("Artifact transfer", self.commands)
        self.assertIsNone(self.api.pod)

    @unittest.skipUnless(os.name != "nt" and shutil.which("flock"), "requires Linux shell utilities")
    def test_upload_resumes_verified_prefix_and_refuses_corruption_or_no_space(self):
        payload = b"synthetic archive" * 64
        for mode in ("resume", "corrupt", "disk", "exhaust", "hostkey", "incomplete"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                pod = root / "pilot"
                pod.mkdir()
                path = root / "local.tar"
                path.write_bytes(payload)
                events = []
                attempts = 0

                def remote(args, _stage, *, input=None, timeout):
                    nonlocal attempts
                    script = args[-1].replace("/pilot", str(pod))
                    if mode == "disk" and "df -PB1" in script:
                        return b"0\n"
                    if mode == "hostkey":
                        raise smoke.HostKeyMismatch("host key mismatch")
                    if input and attempts == 0 and mode in ("resume", "corrupt"):
                        attempts += 1
                        with (pod / "qwen-model.tar.partial").open("ab") as out:
                            out.write(input[:17] if mode == "resume" else b"wrong prefix")
                        raise smoke.CommandFailure("upload", status=255, outcome="ssh_interrupted")
                    if input and mode == "exhaust":
                        attempts += 1
                        raise smoke.CommandFailure("upload", status=255, outcome="connection_refused")
                    if input and mode == "incomplete":
                        input = input[:1]
                    result = subprocess.run(["/bin/sh", "-ec", script], input=input, capture_output=True, timeout=timeout)
                    if result.returncode:
                        raise smoke.CommandFailure("upload", status=result.returncode)
                    return result.stdout

                with patch.object(smoke, "command", side_effect=remote), patch.object(smoke.time, "sleep"), \
                        patch.object(smoke, "UPLOAD_CHUNK", 128):
                    args = (["ssh"], path, "qwen-model.tar", hashlib.sha256(payload).hexdigest(),
                            time.time() + 900, lambda: None, lambda *event: events.append(event))
                    if mode == "resume":
                        smoke.upload_archive(*args)
                        self.assertEqual((pod / "qwen-model.tar").read_bytes(), payload)
                        self.assertTrue(any(row[1:3] == ("verified_offset", 17) for row in events))
                    else:
                        with self.assertRaises(smoke.Stop):
                            smoke.upload_archive(*args)
                        self.assertFalse((pod / "qwen-model.tar").exists())
                        if mode == "exhaust":
                            self.assertEqual(attempts, smoke.UPLOAD_RETRIES + 1)

    def test_upload_time_budget_prevents_ssh(self):
        path = self.dir / "archive"
        path.write_bytes(b"synthetic")
        with patch.object(smoke, "command") as remote, self.assertRaisesRegex(smoke.Stop, "time budget"):
            smoke.upload_archive(["ssh"], path, "qwen-model.tar", "a" * 64,
                                 time.time() + 2, lambda: None, lambda *_: None)
        remote.assert_not_called()

    def test_upload_stops_on_restarted_or_unhealthy_pod(self):
        for changed in ({"startedAt": "new start"}, {"status": "EXITED"}):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as directory:
                self.dir = Path(directory)
                self.upload_pod_change = changed
                with self.assertRaisesRegex(smoke.Stop, "Upload Pod stopped, restarted"):
                    self.launch()
                self.assertIsNone(self.api.pod)
                self.assertNotIn("Isolated inference", self.commands)

    def test_execution_failures_save_only_safe_stage_diagnostics_before_deletion(self):
        cases = [("dependencies", b"No matching distribution found", "missing_distribution"),
                 ("cuda", b"AssertionError: cuda_bfloat16", "cuda_bfloat16"),
                 ("inference", b'{"status": "failed", "stage": "generation"}', "worker_failed_generation")]
        for stage, message, signal in cases:
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as run_dir:
                self.dir = Path(run_dir)
                self.execution_failure = smoke.CommandFailure("Isolated inference", status=1)
                self.diagnostic_output = b"\n".join(
                    f"{stage} {field} ".encode() + base64.b64encode(value)
                    for field, value in {"status": b"finished 1 12\n", "stdout": b"",
                                         "stderr": message + b"\nTOKEN=synthetic-secret"}.items())
                delete = self.api.request

                def verify_before_delete(method, path, data=None):
                    if method == "DELETE":
                        self.assertTrue((self.dir / "execution-diagnostics.json").exists())
                    return delete(method, path, data)

                with patch.object(self.api, "request", side_effect=verify_before_delete), \
                        self.assertRaises(smoke.CommandFailure):
                    self.launch()
                report = smoke.read_json(self.dir / "execution-diagnostics.json")
                self.assertEqual(report["hardware"]["driver"], "595.91.07")
                self.assertEqual(report["stages"][stage]["status"], {"exitCode": 1, "elapsedSeconds": 12})
                self.assertIn(signal, report["stages"][stage]["stderr"]["signals"])
                self.assertNotIn("synthetic-secret", json.dumps(report))
                self.assertIsNone(self.api.pod)

    def test_ssh_interruption_and_failed_diagnostic_retrieval_still_delete(self):
        self.execution_failure = smoke.CommandFailure("Isolated inference", status=255, outcome="ssh_interrupted")
        self.diagnostic_output = smoke.CommandFailure("Execution diagnostics", outcome="timeout")
        with self.assertRaisesRegex(smoke.CommandFailure, "ssh_interrupted"):
            self.launch()
        report = smoke.read_json(self.dir / "execution-diagnostics.json")
        self.assertEqual(report["outcome"], "ssh_interrupted")
        self.assertEqual(report["retrieval"], "unavailable")
        self.assertIsNone(self.api.pod)

    def test_ssh_transport_error_discards_raw_streams(self):
        result = subprocess.CompletedProcess(["ssh"], 255, b"private output", b"private error")
        with patch.object(smoke.subprocess, "run", return_value=result):
            with self.assertRaises(smoke.CommandFailure) as failure:
                smoke.command(["ssh"], "Isolated inference")
        self.assertEqual(failure.exception.status, 255)
        self.assertEqual(failure.exception.outcome, "ssh_interrupted")
        self.assertNotIn("private", str(failure.exception))

    def test_diagnostics_skip_remote_read_inside_cleanup_reserve(self):
        with patch.object(smoke, "command") as command:
            smoke.save_execution_diagnostics(self.dir, ["ssh"], {}, time.time() + 20, time.monotonic(), None)
        command.assert_not_called()
        self.assertEqual(smoke.read_json(self.dir / "execution-diagnostics.json")["retrieval"],
                         "skipped_cleanup_reserve")

    @unittest.skipUnless(os.name != "nt" and shutil.which("sh"), "requires Linux shell utilities")
    def test_worker_shell_drains_capped_output_and_preserves_failed_stage(self):
        script = smoke.shell_script("pod-inference.sh")
        functions = script[script.index("capture_stream()") : script.index("verify_bundle()")]
        self.dir.joinpath("diagnostics").mkdir()
        test_script = "set -eu\n" + functions + """
run_stage dependencies /bin/sh -c 'head -c 50000 /dev/zero; printf "permission denied" >&2; exit 7'
touch should-not-run
"""
        completed = subprocess.run(["/bin/sh", "-c", test_script], cwd=self.dir, timeout=5)
        self.assertEqual(completed.returncode, 7)
        self.assertFalse(self.dir.joinpath("should-not-run").exists())
        diagnostics = self.dir / "diagnostics"
        self.assertEqual((diagnostics / "dependencies.stdout").stat().st_size, smoke.STREAM_LIMIT)
        self.assertEqual((diagnostics / "dependencies.stderr").read_bytes(), b"permission denied")
        self.assertRegex((diagnostics / "dependencies.status").read_text(), r"^finished 7 \d+\n$")

    def test_lost_create_reconciles_without_retry(self):
        self.api.lose_create_response = True
        with self.assertRaisesRegex(smoke.CreateOutcomeUnknown, "create response lost"):
            self.launch()
        self.assertEqual(self.api.calls, [("POST", "/pods"), ("DELETE", "/pods/fakepod123")])
        self.assertIn("startedAt", smoke.read_json(self.dir / "create-attempt.json"))
        self.assertEqual(smoke.read_json(self.dir / "provider-error.json")["category"], "create_outcome_unknown")

    def test_cleanup_failure_preserves_original_provider_status(self):
        with patch.object(smoke, "terminate", side_effect=smoke.Stop("cleanup uncertain")), \
                patch("builtins.print") as output:
            def refused(*_args):
                raise smoke.ApiStatus("POST", 422)
            with self.assertRaisesRegex(smoke.ApiStatus, "POST returned HTTP 422"):
                smoke.run(self.plan, self.dir, self.dir / "key", self.dir, self.api,
                          execute_pilot=refused, arm=self.arm)
        self.assertTrue(any("POST returned HTTP 422" in call.args[0] for call in output.call_args_list))
        self.assertTrue(any("cleanup uncertain" in call.args[0] for call in output.call_args_list))
        self.assertEqual(smoke.read_json(self.dir / "provider-error.json"),
                         {"method": "POST", "status": 422, "category": None, "requestId": None})

    def test_cleanup_failure_after_success_still_fails_the_run(self):
        with patch.object(smoke, "terminate", side_effect=smoke.Stop("cleanup uncertain")):
            with self.assertRaisesRegex(smoke.Stop, "cleanup uncertain"):
                smoke.run(self.plan, self.dir, self.dir / "key", self.dir, self.api,
                          execute_pilot=lambda *_: {}, arm=self.arm)

    def test_create_capacity_reason_is_classified_without_exposing_response(self):
        url = smoke.API + "/pods"
        for detail, expected in [("no instances available", "no_matching_capacity"),
                                 ("There are no longer any instances available", "no_matching_capacity"),
                                 ("unexpected private text", "provider_error")]:
            error = HTTPError(url, 500, "", {"x-request-id": "a" * 32},
                              BytesIO(json.dumps({"detail": detail, "secret": "do not report"}).encode()))
            api = smoke.Runpod("synthetic-key")
            with patch.object(api.opener, "open", side_effect=error):
                with self.assertRaises(smoke.ApiStatus) as failed:
                    api.request("POST", "/pods", {})
            self.assertEqual(failed.exception.category, expected)
            self.assertEqual(failed.exception.request_id, "a" * 32)
            self.assertNotIn(detail, str(failed.exception))

    def test_create_requires_created_status(self):
        from unittest.mock import MagicMock

        response = MagicMock()
        response.__enter__.return_value.status = 202
        api = smoke.Runpod("synthetic-key")
        with patch.object(api.opener, "open", return_value=response):
            with self.assertRaisesRegex(smoke.Stop, "Unexpected HTTP response"):
                api.request("POST", "/pods", {})
        response.__enter__.return_value.read.assert_not_called()

    def test_host_key_mismatch_prevents_transfer_and_deletes(self):
        self.wrong_host_key = True
        with self.assertRaises(smoke.HostKeyMismatch):
            self.launch()
        self.assertEqual(self.commands.count("Pinned SSH readiness"), 1)
        self.assertNotIn("Artifact transfer", self.commands)
        self.assertIsNone(self.api.pod)

    def test_termination_refuses_unrelated_identity(self):
        self.api.pod = {"id": "fakepod123", "name": "unrelated"}
        with self.assertRaisesRegex(smoke.Stop, "identity mismatch"):
            smoke.terminate(self.api, self.plan["name"], "fakepod123", time.time() + 1)
        self.assertEqual(self.api.calls, [])

    def test_termination_supports_v2_pod_ids(self):
        self.api.pod = {"id": "pod_abc123", "name": self.plan["name"]}
        with patch.object(smoke.time, "sleep"):
            self.assertEqual(smoke.terminate(self.api, self.plan["name"], None, time.time() + 1), "pod_abc123")
        self.assertEqual(self.api.calls, [("DELETE", "/pods/pod_abc123")])

    def test_termination_waits_for_new_pod_visibility_before_confirming_absence(self):
        pod_id = "pod_abc123"
        self.api.pod = {"id": pod_id, "name": self.plan["name"]}
        lookup = self.api.get
        with patch.object(self.api, "get", side_effect=[None, lookup(pod_id), None]), \
                patch.object(smoke.time, "sleep"):
            self.assertEqual(smoke.terminate(self.api, self.plan["name"], pod_id, time.time() + 1), pod_id)
        self.assertEqual(self.api.calls, [("DELETE", f"/pods/{pod_id}")])

    def test_price_mismatch_never_connects(self):
        self.plan["maxHourlyUsd"] = 0.5
        with self.assertRaisesRegex(smoke.Stop, "hourly rate"):
            self.launch()
        self.assertNotIn("Pinned SSH readiness", self.commands)
        self.assertIsNone(self.api.pod)

    def test_invalid_approval_fails_before_api(self):
        with self.assertRaisesRegex(smoke.Stop, "Explicit approval"):
            smoke.verify_plan(self.plan, "wrong", self.dir, self.dir / "key", {})

    def test_any_region_plan_requires_autopay_confirmation_before_execution(self):
        artifacts = {}
        stage, key = self.dir, self.dir / "key"
        plan = {
            "region": "ANY", "pod": smoke.pod_spec("ANY"), "reviewedAt": time.time(),
            "quotedHourlyUsd": 0.894, "maxHourlyUsd": 1, "confirmedBalanceUsd": 9.60,
            "fundingTotalUsd": 10, "autoPayDisabled": None, "stage": str(stage), "key": str(key),
            "limits": smoke.PILOT_LIMITS.copy(),
            "artifacts": artifacts, "sources": {name: smoke.sha256(smoke.HERE / name) for name in smoke.SOURCES},
        }
        approval = smoke.plan_digest(plan)
        smoke.verify_plan(plan, approval, stage, key, artifacts)
        with self.assertRaisesRegex(smoke.Stop, "auto-pay"):
            smoke.verify_plan(plan, approval, stage, key, artifacts, for_run=True)
        smoke.verify_plan(plan, approval, stage, key, artifacts, for_run=True, confirm_autopay_off=True)
        plan["maxHourlyUsd"] = 1.01
        with self.assertRaisesRegex(smoke.Stop, "funding policy"):
            smoke.verify_plan(plan, smoke.plan_digest(plan), stage, key, artifacts)
        plan["maxHourlyUsd"] = 1
        plan["limits"]["deleteBySeconds"] += 60
        with self.assertRaisesRegex(smoke.Stop, "limits changed"):
            smoke.verify_plan(plan, smoke.plan_digest(plan), stage, key, artifacts)

    def test_any_region_records_actual_datacenter_and_preserves_placement_filters(self):
        self.plan["pod"] = smoke.pod_spec("ANY")
        self.assertEqual(self.plan["pod"]["gpu"]["minRamPerGpu"], 35)
        self.assertEqual(self.plan["pod"]["dataCenterIds"], [])
        result = self.launch()
        self.assertEqual(result["dataCenterId"], "US-IL-1")
        self.assertTrue(smoke.read_json(self.dir / "terminated.json")["verified"])

    def test_checkout_preflight_uses_only_inventory_and_catalog_reads_and_a_graphql_query(self):
        api = smoke.Runpod("synthetic-key")
        responses = {
            ("GET", smoke.API + "/pods/" + smoke.PREVIOUS_POD): None,
            ("GET", smoke.API + "/pods?includeClusterPods=true"):
                {"pods": [], "pagination": {"hasNextPage": False}},
            ("GET", smoke.API + "/queued-pods"): {"queuedPods": [], "pagination": {"hasNextPage": False}},
            ("GET", smoke.API + "/network-volumes"): {"networkVolumes": [{"name": "unrelated", "id": "private-id"}],
                                                       "pagination": {"hasNextPage": False}},
            ("GET", smoke.API + "/global-volumes"): {"globalVolumes": [], "pagination": {"hasNextPage": False}},
            ("GET", smoke.CATALOG.replace("/catalog/gpus?", "/catalog/gpus/NVIDIA%20GeForce%20RTX%204090?")
             + "&countryCodes=US"):
                {"id": smoke.GPU, "secure": True, "price": {"secure": 0.89},
                 "minRam": 41, "minVcpuCount": 21, "memory": 24, "availability": "LOW",
                 "dataCenters": [{"id": "US-WA-1", "availability": "LOW"}]},
            ("POST", smoke.ACCOUNT): {"data": {"myself": {"clientBalance": 9.80, "currentSpendPerHr": 0}}},
        }
        with patch.object(api, "_request", side_effect=lambda method, url, *_: responses.pop((method, url))) as request:
            result = api.checkout_preflight("US")
        self.assertFalse(responses)
        self.assertEqual(request.call_args.args[2], {"query": "query { myself { clientBalance currentSpendPerHr } }"})
        self.assertTrue(result["previousPodAbsent"])
        self.assertEqual(result["podCount"], 0)
        self.assertEqual(result["pilotNamedNetworkVolumes"], 0)
        self.assertEqual(result["networkVolumeCount"], 1)
        self.assertEqual(result["globalVolumeCount"], 0)
        self.assertEqual(result["queuedPodCount"], 0)
        self.assertEqual(result["catalogMinRamGb"], 41)
        self.assertEqual(result["balanceUsd"], 9.80)
        self.assertNotIn("private-id", json.dumps(result))

    def test_live_checkout_rejects_stale_capacity_rate_and_inventory(self):
        plan = {**self.plan, "region": "US-WA-1"}
        checkout = {"previousPodAbsent": True, "podCount": 0, "queuedPodCount": 0,
                    "networkVolumeCount": 0, "globalVolumeCount": 0, "catalogMinRamGb": 41,
                    "catalogMinVcpu": 10, "catalogVramGb": 24,
                    "datacenterCandidates": [{"id": "US-WA-1", "stock": "LOW"}],
                    "secureCatalogHourlyUsd": 0.89, "balanceUsd": None}
        smoke.verify_checkout(plan, checkout)
        for field, value, error in [
            ("catalogMinRamGb", 31, "approved GPU"), ("datacenterCandidates", [], "approved GPU"),
            ("catalogVramGb", 16, "approved GPU"), ("catalogMinVcpu", 2, "approved GPU"),
            ("secureCatalogHourlyUsd", 1.0, "rate"), ("queuedPodCount", 1, "inventory"),
            ("globalVolumeCount", 1, "inventory"), ("balanceUsd", 0.85, "balance"),
        ]:
            with self.subTest(field=field), self.assertRaisesRegex(smoke.Stop, error):
                smoke.verify_checkout(plan, {**checkout, field: value})

    def test_inventory_requires_complete_pagination(self):
        api = smoke.Runpod("synthetic-key")
        with patch.object(api, "request", side_effect=[
            {"pods": [], "pagination": {"hasNextPage": True, "nextCursor": "next/+"}},
            {"pods": [{"id": smoke.PREVIOUS_POD}], "pagination": {"hasNextPage": False}},
        ]) as request:
            self.assertEqual(api.list_pods(), [{"id": smoke.PREVIOUS_POD}])
        self.assertEqual(request.call_args.args, ("GET", "/pods?cursor=next%2F%2B"))
        with patch.object(api, "request", return_value={"pods": [], "pagination": {"hasNextPage": True}}):
            with self.assertRaisesRegex(smoke.Stop, "cursor"):
                api.list_pods()

    def test_allocated_ram_and_persistent_storage_gate_ssh(self):
        pod = self.api.request("POST", "/pods", {**self.plan["pod"], "name": self.plan["name"]})
        pod["gpu"]["memory"] = 31
        with self.assertRaisesRegex(smoke.Stop, "approved specification"):
            smoke.check_pod(pod, self.plan)
        pod["gpu"]["memory"] = 35
        pod["mounts"] = {"global": {"volumeId": "synthetic"}}
        with self.assertRaisesRegex(smoke.Stop, "approved specification"):
            smoke.check_pod(pod, self.plan)
        pod["mounts"] = {}
        self.assertGreater(smoke.check_pod(pod, self.plan), pod["cost"])

    def test_previous_pod_must_be_absent(self):
        self.api.pod = {"id": smoke.PREVIOUS_POD, "name": "old"}
        with self.assertRaisesRegex(smoke.Stop, "Previous smoke Pod still exists"):
            self.launch()
        self.assertEqual(self.api.calls, [])
        self.assertFalse(self.watchdog_armed)

    def test_watchdog_deletes_after_deadline_even_without_parent_receipt(self):
        name = self.plan["name"]
        self.api.pod = {"id": "fakepod123", "name": name}
        smoke.save_json(self.dir / "intent.json", {"name": name, "start": time.time() - smoke.RUN_SECONDS})
        with patch.object(smoke, "Runpod", return_value=self.api), patch.object(smoke.time, "sleep"):
            smoke.watchdog(self.dir, self.api.key)
        self.assertIsNone(self.api.pod)
        self.assertTrue(smoke.read_json(self.dir / "watchdog-terminated.json")["verified"])

    def test_watchdog_recovers_from_partial_receipts(self):
        name = self.plan["name"]
        self.api.pod = {"id": "fakepod123", "name": name}
        smoke.save_json(self.dir / "intent.json", {"name": name, "start": time.time() - smoke.RUN_SECONDS})
        for filename in ("terminated.json", "pod.json"):
            (self.dir / filename).write_text('{"podId":', encoding="utf-8")
        with patch.object(smoke, "Runpod", return_value=self.api), patch.object(smoke.time, "sleep"):
            smoke.watchdog(self.dir, self.api.key)
        self.assertIsNone(self.api.pod)
        self.assertEqual(smoke.read_json(self.dir / "watchdog-terminated.json")["podId"], "fakepod123")

    def test_unknown_create_is_never_reported_as_verified_absent(self):
        with self.assertRaisesRegex(smoke.Stop, "Termination unverified"):
            smoke.terminate(self.api, self.plan["name"], None, time.time() - 1)
        self.assertEqual(self.api.calls, [])

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI only")
    def test_local_dpapi_round_trip_uses_captured_output(self):
        (self.dir / "SlipUpClipzDev").mkdir()
        with patch.dict(os.environ, {"LOCALAPPDATA": str(self.dir), "RUNPOD_API_KEY": ""}):
            smoke.powershell("""
$ErrorActionPreference = 'Stop'
ConvertTo-SecureString 'synthetic-key-for-test' -AsPlainText -Force |
  Export-Clixml -LiteralPath (Join-Path $env:LOCALAPPDATA 'SlipUpClipzDev/runpod-api-key.clixml')
""", "Test DPAPI credential")
            self.assertEqual(smoke.local_api_key(), "synthetic-key-for-test")


if __name__ == "__main__":
    unittest.main()
