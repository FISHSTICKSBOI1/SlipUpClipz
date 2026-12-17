"""Print a redacted diagnostic for a Salad workload identity JWT."""

import base64
import hashlib
import http.client
import json
import re
from urllib.parse import urlsplit


# Documented by Salad: URL, Metadata header, JSON {"jwt": ...} envelope. NOT documented: claims, alg, lifetime.
IMDS_URL = 'http://169.254.169.254/v1/token'
IMDS_HEADERS = {'Metadata': 'true'}
HTTP_TIMEOUT = 3
MAX_RESPONSE_BYTES = 16 * 1024
# Published workload JWKS from Salad's IMDS docs (recorded in docs/CLOUD_AI_HOSTED_DESKTOP_REHEARSAL.md).
# Key set confirmed reachable earlier; the claim contract it signs is still ASSUMED.
JWKS_URL = 'https://matrix-rest-api.salad.com/.well-known/workload-jwks.json'

P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF
B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B
N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
G = (
    0x6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296,
    0x4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5,
)
BASE64URL = re.compile(r'[A-Za-z0-9_-]+')
SAFE_STRING = re.compile(r'[A-Za-z0-9._:/-]{1,100}')
ID_CLAIMS = frozenset({
    'organization', 'organization_id', 'organization_name',
    'project', 'project_id', 'project_name',
    'container_group', 'container_group_id', 'container_group_name',
    'machine', 'machine_id', 'instance', 'instance_id',
})
TIME_CLAIMS = ('exp', 'iat', 'nbf')
FORBIDDEN_HEADERS = frozenset({'jku', 'jwk', 'x5u', 'crit'})


class ProbeError(Exception):
    """An error whose message is a fixed diagnostic code."""


def fetch(url, headers, error_code):
    try:
        target = urlsplit(url)
        connection_type = {'http': http.client.HTTPConnection,
                           'https': http.client.HTTPSConnection}[target.scheme]
        path = target.path or '/'
        if target.query:
            path += '?' + target.query
        connection = connection_type(target.hostname, target.port, timeout=HTTP_TIMEOUT)
        try:
            connection.request('GET', path, headers=headers)
            with connection.getresponse() as response:
                if response.status != 200:
                    # Sanitized cause: the numeric status only (first step 3 run saw a bare imds_fetch_failed).
                    raise ProbeError(f'{error_code}_http_{int(response.status)}')
                body = response.read(MAX_RESPONSE_BYTES + 1)
                if len(body) > MAX_RESPONSE_BYTES:
                    raise ProbeError(f'{error_code}_too_large')
                return body
        finally:
            connection.close()
    except ProbeError:
        raise
    except TimeoutError:
        raise ProbeError(f'{error_code}_timeout') from None
    except ConnectionRefusedError:
        raise ProbeError(f'{error_code}_refused') from None
    except OSError as error:
        # errno number only, e.g. 101 network unreachable, 113 no route; never messages or addresses.
        raise ProbeError(f'{error_code}_os_{int(error.errno or 0)}') from None
    except (ValueError, KeyError, http.client.HTTPException):
        raise ProbeError(error_code) from None


def decode_segment(segment):
    if not isinstance(segment, str) or not BASE64URL.fullmatch(segment):
        raise ValueError
    data = base64.urlsafe_b64decode(segment + '=' * (-len(segment) % 4))
    if base64.urlsafe_b64encode(data).decode('ascii').rstrip('=') != segment:
        raise ValueError
    return data


def unique_object(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError
        result[name] = value
    return result


def decode_object(data):
    result = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object)
    if not isinstance(result, dict):
        raise ValueError
    return result


def add_points(left, right):
    # None represents the point at infinity. P-256 has curve coefficient a = -3.
    if left is None or right is None:
        return right if left is None else left
    x1, y1 = left
    x2, y2 = right
    if x1 == x2:
        if (y1 + y2) % P == 0:
            return None
        slope = (3 * x1 * x1 - 3) * pow(2 * y1, -1, P) % P
    else:
        slope = (y2 - y1) * pow(x2 - x1, -1, P) % P
    x = (slope * slope - x1 - x2) % P
    return x, (slope * (x1 - x) - y1) % P


def multiply_point(scalar, point):
    result = None
    while scalar:
        if scalar & 1:
            result = add_points(result, point)
        point = add_points(point, point)
        scalar >>= 1
    return result


def verify_es256(message, signature, public_key):
    x, y = public_key
    if not (0 <= x < P and 0 <= y < P and (y * y - x**3 + 3 * x - B) % P == 0):
        return False
    if len(signature) != 64:
        return False
    r = int.from_bytes(signature[:32], 'big')
    s = int.from_bytes(signature[32:], 'big')
    if not (0 < r < N and 0 < s < N):
        return False
    digest = int.from_bytes(hashlib.sha256(message).digest(), 'big')
    inverse = pow(s, -1, N)
    point = add_points(multiply_point(digest * inverse % N, G),
                       multiply_point(r * inverse % N, public_key))
    return point is not None and point[0] % N == r


def select_key(body, kid):
    try:
        keys = decode_object(body).get('keys')
        if not isinstance(keys, list):
            raise ValueError
        # ES256 compatibility first (RFC 7517 allows the same kid on keys of different types),
        # then require exactly one compatible key for this kid.
        compatible = [key for key in keys if isinstance(key, dict) and key.get('kty') == 'EC'
                      and key.get('crv') == 'P-256' and key.get('alg') in (None, 'ES256')
                      and key.get('use') in (None, 'sig')]
        matches = [key for key in compatible if key.get('kid') == kid]
        if not matches:
            raise ProbeError('unknown_kid')
        key, = matches
        if 'd' in key:
            raise ValueError
        x, y = (decode_segment(key.get(name)) for name in ('x', 'y'))
        if len(x) != 32 or len(y) != 32:
            raise ValueError
        return int.from_bytes(x, 'big'), int.from_bytes(y, 'big')
    except (ValueError, RecursionError):
        raise ProbeError('invalid_jwks') from None


SHORT_NAME = re.compile(r'[A-Za-z0-9]{1,16}')
KID = re.compile(r'[A-Za-z0-9_-]{1,64}')
CLAIM_NAME = re.compile(r'[a-z0-9_]{1,40}')


def safe_string(value):
    return isinstance(value, str) and SAFE_STRING.fullmatch(value) is not None


def redacted_report(header, claims):
    values = {name: value for name, value in claims.items()
              if name in ID_CLAIMS | {'iss', 'aud'} and safe_string(value)}
    audience = claims.get('aud')
    if isinstance(audience, list) and all(safe_string(value) for value in audience):
        values['aud'] = audience
    for name in TIME_CLAIMS:
        value = claims.get(name)
        if type(value) in (int, float) and abs(value) <= 2**53:
            values[name] = value
    lifetime = None
    if 'exp' in values and 'iat' in values:
        lifetime = values['exp'] - values['iat']
    # Diagnostic fields are token-controlled: keep them to tight fixed shapes (review finding).
    header_out = {name: header[name] for name in ('alg', 'typ')
                  if isinstance(header.get(name), str) and SHORT_NAME.fullmatch(header[name])}
    if isinstance(header.get('kid'), str) and KID.fullmatch(header['kid']):
        header_out['kid'] = header['kid']
    return {
        'header': header_out,
        'claim_names': sorted(name for name in claims if CLAIM_NAME.fullmatch(name))[:32],
        'claims': values,
        'signature_valid': True,
        'lifetime_seconds': lifetime,
    }


def probe():
    body = fetch(IMDS_URL, IMDS_HEADERS, 'imds_fetch_failed')
    try:
        # Salad's IMDS answers application/json {"jwt": "<compact JWT>"} (docs.salad.com/reference/imds/get-token).
        envelope = decode_object(body)
        token = envelope.get('jwt')
        if set(envelope) != {'jwt'} or not isinstance(token, str):
            raise ValueError
        protected, payload, signature_segment = token.split('.')
        header = decode_object(decode_segment(protected))
        if header.get('alg') != 'ES256':
            raise ProbeError('unsupported_alg')
        if FORBIDDEN_HEADERS.intersection(header):
            raise ProbeError('forbidden_header')
        kid = header.get('kid')
        if not isinstance(kid, str) or not kid:
            raise ProbeError('invalid_kid')
        claims = decode_object(decode_segment(payload))
        signature = decode_segment(signature_segment)
    except (ValueError, RecursionError):
        raise ProbeError('invalid_token') from None

    if JWKS_URL is None:
        raise ProbeError('jwks_unconfigured')
    if not JWKS_URL.startswith('https://'):
        raise ProbeError('invalid_jwks_url')
    key = select_key(fetch(JWKS_URL, {}, 'jwks_fetch_failed'), kid)
    if not verify_es256(f'{protected}.{payload}'.encode('ascii'), signature, key):
        raise ProbeError('invalid_signature')
    line = json.dumps(redacted_report(header, claims), allow_nan=False)
    if token in line or signature_segment in line:
        raise ProbeError('unsafe_output')
    return line


def main():
    try:
        print(probe())
        return 0
    except ProbeError as error:
        print(json.dumps({'error': str(error)}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
