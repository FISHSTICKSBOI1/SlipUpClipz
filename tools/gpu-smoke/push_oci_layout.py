"""Usage: python push_oci_layout.py OCI_LAYOUT_DIR [--publisher-dpapi RECORD]

Default: interactive masked publisher prompts. With --publisher-dpapi, the existing Windows
CurrentUser DPAPI record (UTF-16LE token, written by Connect-GhcrSaladPilot.ps1) is decrypted
in this process only; the token never reaches argv, environment, stdout or logs.
"""
import base64
import getpass
import hashlib
import http.client
import json
import os
import re
import sys
import warnings
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import parse_http_list, parse_keqv_list

DIGEST = "sha256:8f40c20f24da67038c299e0894ba09d9e9d1f07e95f07c23c291cec4360fbc8f"
# Reviewed pins: v1 (step 2), v2 (step 3 run 1; IMDS {"jwt"} envelope), v3 (sanitized IMDS failure cause; not yet pushed).
ALLOWED_DIGESTS = frozenset({
    "sha256:87da91feecbf7d7ccd011a4c6991d3629a28c7af52517a600f55e4fcab50c4a7",  # v4: full AI image + enrollment rehearsal + cloudflared 2026.11.2 (pushed)
    "sha256:fd5cf275df9b0bc270ad904be3ad226fb4d26920c3090f4d2b13eae36b956136",  # slim v1: enrollment-only, derived from v4 (no weights/PyTorch/CUDA); superseded
    "sha256:d78fffed2e0286358bad9665b9a472ced01bd65e142807d6b05eb28f1ed51c26",  # slim v2: bounded /challenge retry (0c998a8d); superseded
    "sha256:60b531002fb6f860a72dd1be9aef7160d727e2de9a8c2bbedbe4120bb2c41372",  # slim v3: + check codes, deadline race fix (b739ddc7)
    "sha256:7f9cb21c7549135ed83423fde12dc2b8a21d89a9616ed335b4bf55c999e68fd5",  # step 5 image v5: v4 AI layers + repo modules top layer (job loop, --salad-step5)
    DIGEST,
    "sha256:e3d2fc21f227ab0d0deb099e46e08daa723313c21a0fe12f28906af076d82cb0",
    "sha256:ca770035db5a7ae1164c1d6d34c9d6d98aa35407d47388959e7a0bc4402873c9",  # v3: sanitized IMDS failure cause (status/errno)
})
REGISTRY = "https://ghcr.io"
MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json"
BLOCK_SIZE = 1024 * 1024


SAFE_REASON = re.compile(r"[a-z ]{1,40}(?: (?:GET|HEAD|POST|PUT|PATCH) [0-9]{3})?")


def progress(line):
    print(line, file=sys.stderr, flush=True)


def read_dpapi_token(record):
    """Decrypt a CurrentUser DPAPI record (no entropy) holding a UTF-16LE token. Windows only."""
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    if record.is_symlink() or record.name != "ghcr-salad-pilot-publisher.dpapi":
        raise ValueError("publisher record")
    data = record.read_bytes()
    if not 0 < len(data) <= 4096:
        raise ValueError("publisher record")
    source = ctypes.create_string_buffer(data, len(data))
    blob_in, blob_out = Blob(len(data), ctypes.cast(source, ctypes.POINTER(ctypes.c_char))), Blob()
    crypt32, kernel32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    CRYPTPROTECT_UI_FORBIDDEN = 0x1
    if not crypt32.CryptUnprotectData(ctypes.byref(blob_in), None, None, None, None,
                                      CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out)):
        raise ValueError("publisher record")
    try:
        plain = ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        ctypes.memset(blob_out.pbData, 0, blob_out.cbData)
        kernel32.LocalFree(blob_out.pbData)
    token = plain.decode("utf-16-le")
    if not re.fullmatch(r"[!-~]{20,255}", token):
        raise ValueError("publisher record")
    return token


class Registry:
    def __init__(self, origin, *, repository, allow_test_loopback=False):
        url = urlsplit(origin)
        if origin != REGISTRY and not (
            allow_test_loopback and url.scheme == "http" and url.hostname == "127.0.0.1"
            and url.port and origin == f"http://127.0.0.1:{url.port}"
        ):
            raise ValueError("registry origin")
        self.origin = origin
        self.connection = (http.client.HTTPSConnection if url.scheme == "https"
                           else http.client.HTTPConnection)
        self.authority = url.netloc
        self.repository = repository
        self.prefix = f"/v2/{repository}"
        self.token = None

    def request(self, method, path, expected, *, headers=None, body=None, read_limit=0):
        conn = self.connection(self.authority, timeout=120, blocksize=BLOCK_SIZE)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            with conn.getresponse() as response:
                if response.status not in expected:
                    # Sanitized: method and status only (no path, headers or body).
                    raise ValueError(f"registry response {method} {response.status}")
                data = response.read(read_limit + 1) if read_limit else b""
                if len(data) > read_limit:
                    raise ValueError("registry response size")
                return response.status, response.headers, data
        finally:
            conn.close()

    def authenticate(self, username, password):
        _, headers, _ = self.request("GET", "/v2/", {401})
        scheme, _, challenge = headers["WWW-Authenticate"].partition(" ")
        params = parse_keqv_list(parse_http_list(challenge))
        if scheme.lower() != "bearer" or params.get("realm") != self.origin + "/token":
            raise ValueError("registry challenge")
        if params.get("service") != self.authority:
            raise ValueError("registry service")
        query = urlencode({"service": self.authority, "scope": f"repository:{self.repository}:pull,push"})
        basic = base64.b64encode(f"{username}:{password}".encode()).decode("ascii")
        _, _, data = self.request("GET", "/token?" + query, {200},
                                  headers={"Authorization": "Basic " + basic}, read_limit=BLOCK_SIZE)
        reply = json.loads(data)
        self.token = reply.get("token") or reply["access_token"]
        if not re.fullmatch(r"[!-~]+", self.token):
            raise ValueError("registry token")

    def authorized(self, method, path, expected, *, headers=None, **kwargs):
        return self.request(method, path, expected,
                            headers={**(headers or {}), "Authorization": "Bearer " + self.token}, **kwargs)

    def upload_blob(self, digest, size, source):
        status, _, _ = self.authorized("HEAD", self.prefix + "/blobs/" + digest, {200, 404})
        if status == 200:
            progress("  already in registry, skipped")
            return
        start = self.prefix + "/blobs/uploads/"
        _, headers, _ = self.authorized("POST", start, {202}, headers={"Content-Length": "0"})
        upload = urlsplit(urljoin(self.origin + start, headers["Location"]))
        # Sanitized sub-reasons: never include the URL itself.
        if upload.scheme + "://" + upload.netloc != self.origin:
            raise ValueError("upload location origin")
        if upload.fragment:
            raise ValueError("upload location fragment")
        # GHCR answers with /blobs/upload/<session> (singular); the OCI spec examples use /uploads/.
        allowed = (start, self.prefix + "/blobs/upload/")
        session_prefix = next((prefix for prefix in allowed if upload.path.startswith(prefix)), None)
        if session_prefix is None:
            raise ValueError("upload location prefix")
        if (not re.fullmatch(re.escape(session_prefix) + r"[A-Za-z0-9._~-]+", upload.path)
                or upload.path.rsplit("/", 1)[-1] in {".", ".."}):
            raise ValueError("upload location session")
        # Preserve the registry's opaque upload state in the query string.
        if any(key == "digest" for key, _ in parse_qsl(upload.query, keep_blank_values=True)):
            raise ValueError("upload location digest")
        query = (upload.query + "&" if upload.query else "") + urlencode({"digest": digest})
        path = urlunsplit(("", "", upload.path, query, ""))
        self.authorized("PUT", path, {201}, body=source,
                        headers={"Content-Type": "application/octet-stream", "Content-Length": str(size)})


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def blob_path(layout, digest):
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("blob digest")
    return layout / "blobs" / "sha256" / digest[7:]


def layout_digest(layout):
    """The layout's single manifest digest, which must be one of the reviewed pins."""
    try:
        index = json.loads((Path(layout) / "index.json").read_text())
        digest, = [item["digest"] for item in index["manifests"]]
    except (OSError, ValueError, KeyError, TypeError):
        digest = DIGEST  # Layouts without an index (tests) keep the original pin.
    if digest not in ALLOWED_DIGESTS | {DIGEST}:
        raise ValueError("manifest not pinned")
    return digest


def push(layout, username, password, *, repository, origin=REGISTRY, allow_test_loopback=False):
    registry = Registry(origin, repository=repository, allow_test_loopback=allow_test_loopback)
    DIGEST = layout_digest(layout)
    with blob_path(layout, DIGEST).open("rb") as source:
        manifest = source.read(BLOCK_SIZE + 1)
    if len(manifest) > BLOCK_SIZE or sha256(manifest) != DIGEST:
        raise ValueError("manifest digest")
    parsed = json.loads(manifest)
    if parsed["schemaVersion"] != 2 or parsed.get("mediaType", MEDIA_TYPE) != MEDIA_TYPE:
        raise ValueError("manifest type")

    with ExitStack() as files:
        blobs = {}
        for descriptor in [parsed["config"], *parsed["layers"]]:
            digest, size = descriptor["digest"], descriptor["size"]
            if type(size) is not int or size < 0:
                raise ValueError("blob size")
            if digest in blobs:
                if blobs[digest][0] != size:
                    raise ValueError("conflicting blob size")
                continue
            source = files.enter_context(blob_path(layout, digest).open("rb"))
            actual = hashlib.sha256()
            length = 0
            while block := source.read(BLOCK_SIZE):
                actual.update(block)
                length += len(block)
            if "sha256:" + actual.hexdigest() != digest or length != size:
                raise ValueError("blob digest or size")
            source.seek(0)
            blobs[digest] = (size, source)
        progress("STAGE authenticate")
        registry.authenticate(username, password)
        for index, (digest, (size, source)) in enumerate(blobs.items(), 1):
            progress(f"STAGE blob {index}/{len(blobs)} {digest[7:19]} {size} bytes")
            registry.upload_blob(digest, size, source)

    progress("STAGE manifest")

    path = registry.prefix + "/manifests/" + DIGEST
    registry.authorized("PUT", path, {201}, headers={"Content-Type": MEDIA_TYPE}, body=manifest)
    _, _, stored = registry.authorized("GET", path, {200}, headers={"Accept": MEDIA_TYPE}, read_limit=BLOCK_SIZE)
    if sha256(stored) != DIGEST:
        raise ValueError("remote manifest digest")


class PilotConfigError(ValueError):
    pass


def pilot_registry_settings():
    path = os.environ.get("SLIPUP_PILOT_CONFIG")
    if not path and os.environ.get("LOCALAPPDATA"):
        path = Path(os.environ["LOCALAPPDATA"]) / "SlipUpClipzDev/cloud-ai-pilot-control/pilot-config.json"
    if not path or not Path(path).is_absolute():
        raise PilotConfigError("Pilot configuration requires an absolute SLIPUP_PILOT_CONFIG path")
    try:
        config = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        image, username = config["imageRepository"], config["registryUsername"]
        component = r"[a-z0-9]+(?:[._-][a-z0-9]+)*"
        if not re.fullmatch(rf"ghcr\.io/{component}/{component}", image):
            raise ValueError()
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}", username):
            raise ValueError()
    except (OSError, KeyError, TypeError, ValueError):
        raise PilotConfigError("Create a private pilot-config.json with valid registry settings") from None
    return image.removeprefix("ghcr.io/"), username


def main(args):
    try:
        repository, owner = pilot_registry_settings()
        if len(args) == 3 and args[1] == "--publisher-dpapi":
            username, password = owner, read_dpapi_token(Path(args[2]))
        elif len(args) == 1 and sys.stdin.isatty() and sys.stderr.isatty():
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                username = getpass.getpass("GHCR publisher username: ")
                password = getpass.getpass("GHCR publisher token: ")
        else:
            raise ValueError("usage")
        if not username or ":" in username or not password:
            raise ValueError("missing publisher credential")
        push(Path(args[0]), username, password, repository=repository)
    except (Exception, KeyboardInterrupt) as error:
        # Only our own fixed ValueError messages are shown; anything else is reduced to its type.
        detail = str(error) if isinstance(error, PilotConfigError) or (
            isinstance(error, ValueError) and SAFE_REASON.fullmatch(str(error))) else ""
        print(f"FAIL OCI_PUSH reason={type(error).__name__}{(': ' + detail) if detail else ''}")
        return 1
    print("PASS OCI_PUSH")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
