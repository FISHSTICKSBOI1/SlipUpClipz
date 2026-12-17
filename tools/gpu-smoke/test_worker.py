import tempfile
import unittest
import wave
from pathlib import Path

import worker


class ReferenceValidation(unittest.TestCase):
    def test_staged_speech_reference_matches_pin(self):
        path = worker.HERE / "reference.espeak-ng.wav"
        worker.verify_pilot_reference(path, worker.sha256(path))
        with self.assertRaisesRegex(ValueError, "reference_not_pinned"):
            worker.verify_pilot_reference(path, "0" * 64)

    def test_worker_rejects_python_network_events(self):
        for event in ("socket.connect", "socket.bind", "socket.getaddrinfo", "socket.sendto"):
            with self.assertRaises(PermissionError):
                worker.deny_python_network(event, ())

    def test_reference_integrity_format_duration_and_silence(self):
        # Byte-level fixture for the validator only. No inference uses this signal.
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "fixture.wav"
            for rate, frames, sample in [(24000, 24000, b"\x01\x00"), (16000, 24000, b"\x01\x00"),
                                         (24000, 10, b"\x01\x00"), (24000, 24000, b"\x00\x00")]:
                with self.subTest(rate=rate, frames=frames, sample=sample):
                    with wave.open(str(path), "wb") as wav:
                        wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                        wav.writeframes(sample * frames)
                    if rate == 24000 and frames == 24000 and sample != b"\x00\x00":
                        worker.verify_reference(path, worker.sha256(path))
                        with self.assertRaises(ValueError):
                            worker.verify_reference(path, "0" * 64)
                    else:
                        with self.assertRaises(ValueError):
                            worker.verify_reference(path, worker.sha256(path))

    def test_unexpected_model_file_rejected_without_loading(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "untrusted.py").touch()
            with self.assertRaisesRegex(ValueError, "model_file_set"):
                worker.verify_model(path)
