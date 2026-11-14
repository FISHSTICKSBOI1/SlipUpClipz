import hashlib
from io import BytesIO
import json
import unittest
import wave

from image_worker import request
from stage_worker_image import allowed_runtime_file


class WorkerImageTests(unittest.TestCase):
    def test_context_allowlist(self):
        self.assertTrue(allowed_runtime_file("host-wheelhouse/torch.whl"))
        for path in ("reference.espeak-ng.wav", "output.wav", ".env", "pilot-key",
                     "host-wheelhouse/../private.whl", "host-wheelhouse/audio.wav"):
            self.assertFalse(allowed_runtime_file(path))

    def test_request_requires_canonical_wav_and_exact_digest(self):
        audio = BytesIO()
        with wave.open(audio, "wb") as wav:
            wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
            wav.writeframes(bytes(48000))
        raw = audio.getvalue()
        payload = {"text": "One line.", "refText": "Reference line.",
                   "referenceSha256": hashlib.sha256(raw).hexdigest()}
        self.assertEqual(request(json.dumps(payload).encode(), raw), payload)
        for value, media in (({**payload, "volume": "other"}, raw),
                             ({**payload, "text": "x" * 501}, raw),
                             (payload, raw[:-2]), (payload, raw[:-1] + b"x")):
            with self.assertRaises(ValueError):
                request(json.dumps(value).encode(), media)
