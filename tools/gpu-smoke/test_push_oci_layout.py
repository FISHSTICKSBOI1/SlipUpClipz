import base64
import contextlib
import io
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import push_oci_layout as tool


PUSH = tool.push
REPOSITORY = "pilot-fixture/worker"


class PushTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.layout = Path(tmp.name)
        (self.layout / "blobs" / "sha256").mkdir(parents=True)
        self.config = self.blob(b"{}")
        self.layer_bytes = b"x" * (tool.BLOCK_SIZE + 29)
        self.layer = self.blob(self.layer_bytes)
        self.manifest = json.dumps({
            "schemaVersion": 2, "mediaType": tool.MEDIA_TYPE, "config": self.config, "layers": [self.layer],
        }, indent=2).encode() + b"\n"
        self.digest = self.blob(self.manifest)["digest"]
        self.calls = []
        self.returned_manifest = self.manifest
        self.token_status = 200
        self.prefix = f"/v2/{REPOSITORY}"
        fixture = self

        class RegistryHandler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def respond(self):
                target = urlsplit(self.path)
                auth = self.headers.get("Authorization")
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                fixture.calls.append((self.command, target.path, parse_qs(target.query), auth, body))
                status, headers, data = fixture.response(self.command, target.path)
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)

            do_GET = do_HEAD = do_POST = do_PUT = respond

        server = ThreadingHTTPServer(("127.0.0.1", 0), RegistryHandler)
        self.authority = f"127.0.0.1:{server.server_port}"
        self.origin = "http://" + self.authority
        worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.addCleanup(patch.stopall)
        patch.object(tool, "DIGEST", self.digest).start()

    def blob(self, data):
        digest = tool.sha256(data)
        tool.blob_path(self.layout, digest).write_bytes(data)
        return {"digest": digest, "size": len(data)}

    def response(self, method, path):
        if path == "/v2/":
            challenge = f'Bearer realm="{self.origin}/token",service="{self.authority}"'
            return 401, {"WWW-Authenticate": challenge}, b""
        if path == "/token":
            data = b'{"token":"fixture-bearer"}' if self.token_status == 200 else b"fixture-private-token"
            return self.token_status, {}, data
        if method == "HEAD":
            return (200 if path.endswith(self.config["digest"]) else 404), {}, b""
        if method == "POST":
            return 202, {"Location": self.prefix + "/blobs/uploads/upload?_state=opaque%2Bstate"}, b""
        if method == "PUT":
            return 201, {}, b""
        if method == "GET" and path == self.prefix + "/manifests/" + self.digest:
            return 200, {}, self.returned_manifest
        return 500, {}, b""

    def push(self, layout=None, username="fixture-user", password="fixture-private-token"):
        PUSH(layout or self.layout, username, password, repository=REPOSITORY, origin=self.origin, allow_test_loopback=True)

    def test_push_preserves_manifest_and_uploads_only_missing_blob(self):
        self.push()
        config_path = self.prefix + "/blobs/" + self.config["digest"]
        layer_path = self.prefix + "/blobs/" + self.layer["digest"]
        uploads = self.prefix + "/blobs/uploads/"
        manifest_path = self.prefix + "/manifests/" + self.digest
        self.assertEqual([(method, path) for method, path, *_ in self.calls], [
            ("GET", "/v2/"), ("GET", "/token"), ("HEAD", config_path), ("HEAD", layer_path),
            ("POST", uploads), ("PUT", uploads + "upload"), ("PUT", manifest_path), ("GET", manifest_path),
        ])
        self.assertIsNone(self.calls[0][3])
        self.assertEqual(self.calls[1][2], {
            "service": [self.authority], "scope": [f"repository:{REPOSITORY}:pull,push"],
        })
        self.assertEqual(self.calls[1][3], "Basic " + base64.b64encode(b"fixture-user:fixture-private-token").decode())
        self.assertTrue(all(call[3] == "Bearer fixture-bearer" for call in self.calls[2:]))
        self.assertEqual(self.calls[5][2], {"_state": ["opaque+state"], "digest": [self.layer["digest"]]})
        self.assertEqual(self.calls[5][4], self.layer_bytes)
        self.assertEqual(self.calls[6][4], self.manifest)

    def test_corrupt_blob_aborts_before_registry_requests(self):
        with tool.blob_path(self.layout, self.layer["digest"]).open("r+b") as source:
            source.write(b"y")
        with self.assertRaisesRegex(ValueError, "blob digest"):
            self.push()
        self.assertEqual(self.calls, [])

    def test_corrupt_pinned_manifest_aborts_before_registry_requests(self):
        tool.blob_path(self.layout, self.digest).write_bytes(self.manifest + b" ")
        with self.assertRaisesRegex(ValueError, "manifest digest"):
            self.push()
        self.assertEqual(self.calls, [])

    def test_changed_remote_manifest_fails(self):
        self.returned_manifest = self.manifest + b" "
        with self.assertRaisesRegex(ValueError, "remote manifest digest"):
            self.push()

    def test_auth_failure_emits_only_fixed_line(self):
        self.token_status = 403
        stdout, stderr = io.StringIO(), io.StringIO()
        with (contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr),
              patch.object(tool.sys.stdin, "isatty", return_value=True),
              patch.object(stderr, "isatty", return_value=True),
              patch.object(tool.getpass, "getpass", side_effect=["fixture-user", "fixture-private-token"]),
              patch.object(tool, "push", side_effect=self.push)):
            self.assertEqual(tool.main([str(self.layout)]), 1)
        self.assertEqual(stdout.getvalue(), "FAIL OCI_PUSH reason=ValueError: registry response GET 403\n")
        self.assertEqual(stderr.getvalue(), "STAGE authenticate\n")
        for secret in ("fixture-user", "fixture-private-token"):
            self.assertNotIn(secret, stdout.getvalue() + stderr.getvalue())

    def test_plain_http_requires_explicit_numeric_loopback_override(self):
        with self.assertRaisesRegex(ValueError, "registry origin"):
            tool.Registry(self.origin, repository=REPOSITORY)
        with self.assertRaisesRegex(ValueError, "registry origin"):
            tool.Registry("http://localhost:5000", repository=REPOSITORY, allow_test_loopback=True)


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(__import__("sys").platform == "win32", "Windows DPAPI")
class DpapiRecordTest(unittest.TestCase):
    def protect(self, text):
        import ctypes
        from ctypes import wintypes

        class Blob(ctypes.Structure):
            _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]
        data = text.encode("utf-16-le")
        buf = ctypes.create_string_buffer(data, len(data))
        src, out = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), Blob()
        self.assertTrue(ctypes.windll.crypt32.CryptProtectData(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(out)))
        try:
            return ctypes.string_at(out.pbData, out.cbData)
        finally:
            ctypes.windll.kernel32.LocalFree(out.pbData)

    def test_round_trip_and_name_and_format_checks(self):
        import push_oci_layout as push
        fake = "ghp_" + "x" * 36
        with tempfile.TemporaryDirectory() as directory:
            record = Path(directory) / "ghcr-salad-pilot-publisher.dpapi"
            record.write_bytes(self.protect(fake))
            self.assertEqual(push.read_dpapi_token(record), fake)
            wrong = Path(directory) / "other.dpapi"
            wrong.write_bytes(record.read_bytes())
            with self.assertRaises(ValueError):
                push.read_dpapi_token(wrong)
            record.write_bytes(self.protect("short"))
            with self.assertRaises(ValueError):
                push.read_dpapi_token(record)
            record.write_bytes(b"not dpapi")
            with self.assertRaises(ValueError):
                push.read_dpapi_token(record)

    def test_main_rejects_bad_dpapi_usage_without_output_of_secret(self):
        import push_oci_layout as push
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(push.main(["layout", "--publisher-dpapi", "missing/ghcr-salad-pilot-publisher.dpapi"]), 1)
        self.assertTrue(out.getvalue().startswith("FAIL OCI_PUSH reason="))
