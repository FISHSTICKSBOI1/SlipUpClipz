"""In-memory signing key for the offline Salad pilot enrollment protocol."""

import base64
import hashlib
import hmac
import json
import os
import re
import sys

from salad_identity_probe import G, N, multiply_point


_AUDIENCE = 'urn:slipupclipz:cloud-ai:pilot-enrollment'
_BINDING_FIELDS = ('organization', 'project', 'groupId', 'instanceId', 'leaseId', 'generationId')
_UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
_MAX_SAFE_INTEGER = (1 << 53) - 1
# SEQUENCE containing id-ecPublicKey / prime256v1 and an uncompressed point BIT STRING.
_SPKI_PREFIX = bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d03010703420004')


def _base64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def _new_scalar():
    while True:
        scalar = int.from_bytes(os.urandom(32), 'big')
        if 1 <= scalar < N:
            return scalar


def _sign(private_scalar, message):
    """Return the RFC 6979 P-256/SHA-256 signature in IEEE-P1363 form."""
    digest = int.from_bytes(hashlib.sha256(message).digest(), 'big')
    seed = private_scalar.to_bytes(32, 'big') + (digest % N).to_bytes(32, 'big')
    key = bytes(32)
    value = b'\x01' * 32
    key = hmac.digest(key, value + b'\x00' + seed, 'sha256')
    value = hmac.digest(key, value, 'sha256')
    key = hmac.digest(key, value + b'\x01' + seed, 'sha256')
    value = hmac.digest(key, value, 'sha256')

    while True:
        value = hmac.digest(key, value, 'sha256')
        nonce = int.from_bytes(value, 'big')
        if 1 <= nonce < N:
            x, _ = multiply_point(nonce, G)
            r = x % N
            s = pow(nonce, -1, N) * (digest + r * private_scalar) % N
            if r and s:
                return r.to_bytes(32, 'big') + s.to_bytes(32, 'big')
        key = hmac.digest(key, value + b'\x00', 'sha256')
        value = hmac.digest(key, value, 'sha256')


class SaladEnrollmentKey:
    """Keep the signing key in memory and load it into TLS through Linux memfd."""

    __slots__ = ('__scalar', '__public_key', '__fingerprint')

    def __init__(self):
        self.__scalar = _new_scalar()
        x, y = multiply_point(self.__scalar, G)
        der = _SPKI_PREFIX + x.to_bytes(32, 'big') + y.to_bytes(32, 'big')
        self.__public_key = _base64url(der)
        self.__fingerprint = hashlib.sha256(der).hexdigest()

    def __repr__(self):
        return '<SaladEnrollmentKey>'

    def __getstate__(self):
        raise TypeError('SaladEnrollmentKey cannot be serialized')

    @property
    def public_key(self):
        """Return the unpadded base64url-encoded SPKI DER public key."""
        return self.__public_key

    @property
    def fingerprint(self):
        """Return the SHA-256 hex digest of the SPKI DER public key."""
        return self.__fingerprint

    def fingerprint_line(self, lease):
        if not isinstance(lease, str) or not _UUID.fullmatch(lease):
            raise ValueError('lease must be a lowercase UUID')
        return json.dumps({'slipup_enrollment_key': self.fingerprint, 'lease': lease, 'v': 1},
                          separators=(',', ':'))

    def load_tls_certificate(self, context, certificate_chain):
        if sys.platform != 'linux' or not hasattr(os, 'memfd_create'):
            raise OSError('enrollment_memfd_unavailable')
        key_fd = os.memfd_create('slipup-worker-key', os.MFD_CLOEXEC)
        try:
            cert_fd = os.memfd_create('slipup-worker-cert', os.MFD_CLOEXEC)
            try:
                # SEC1 ECPrivateKey with named-curve parameters for prime256v1.
                der = (bytes.fromhex('30310201010420') + self.__scalar.to_bytes(32, 'big')
                       + bytes.fromhex('a00a06082a8648ce3d030107'))
                pem = (b'-----BEGIN EC PRIVATE KEY-----\n' + base64.encodebytes(der)
                       + b'-----END EC PRIVATE KEY-----\n')
                chain = certificate_chain.encode('ascii')
                if os.write(key_fd, pem) != len(pem) or os.write(cert_fd, chain) != len(chain):
                    raise OSError('enrollment_memfd_write_failed')
                context.load_cert_chain(f'/proc/self/fd/{cert_fd}', f'/proc/self/fd/{key_fd}')
            finally:
                os.close(cert_fd)
        finally:
            os.close(key_fd)

    def prove(self, binding, nonce, evidence):
        """Return the base64url signature for the binding, challenge, and evidence."""
        fields = [binding[name] for name in _BINDING_FIELDS]
        if not all(isinstance(value, str) for value in (*fields, nonce, evidence)):
            raise ValueError('binding identifiers, nonce, and evidence must be strings')
        deadline = binding['deadline']
        if (type(deadline) not in (int, float)
                or abs(deadline) > _MAX_SAFE_INTEGER or deadline % 1 != 0):
            raise ValueError('deadline must be a safe integer')

        # Node hashes strings as UTF-8, replacing any unpaired UTF-16 surrogates.
        evidence_text = evidence.encode('utf-16-le', 'surrogatepass').decode('utf-16-le', 'replace')
        evidence_hash = hashlib.sha256(evidence_text.encode('utf-8')).hexdigest()
        proof = json.dumps([_AUDIENCE, *fields, int(deadline), nonce,
                            evidence_hash, self.fingerprint],
                           ensure_ascii=False, separators=(',', ':'))
        # JSON.stringify preserves Unicode characters and escapes lone surrogates.
        proof = proof.encode('utf-16-le', 'surrogatepass').decode('utf-16-le', 'surrogatepass')
        return _base64url(_sign(self.__scalar, proof.encode('utf-8', 'backslashreplace')))
