import base64
import hashlib
import json
import pickle
import unittest
from unittest.mock import patch

from salad_enrollment_key import SaladEnrollmentKey, _sign
from salad_identity_probe import N


# RFC 6979 A.2.5, public test key and SHA-256 signatures.
TEST_SCALAR = 0xC9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721
TEST_SCALAR_BYTES = TEST_SCALAR.to_bytes(32, 'big')
TEST_SPKI = bytes.fromhex(
    '3059301306072a8648ce3d020106082a8648ce3d03010703420004'
    '60FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB6'
    '7903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299'
)
LEASE = '01234567-89ab-cdef-0123-456789abcdef'


class SaladEnrollmentKeyTests(unittest.TestCase):
    def setUp(self):
        with patch('salad_enrollment_key.os.urandom', return_value=TEST_SCALAR_BYTES):
            self.key = SaladEnrollmentKey()

    def test_rfc6979_sha256_sample(self):
        expected = bytes.fromhex(
            'EFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716'
            'F7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8'
        )
        self.assertEqual(_sign(TEST_SCALAR, b'sample'), expected)

    def test_rfc6979_sha256_test(self):
        expected = bytes.fromhex(
            'F1ABB023518351CD71D881567B1EA663ED3EFCF6C5132B354F28D3B0B7D38367'
            '019F4113742A2B14BD25926B49C649155F267E60D3814B4C0CC84250E46F0083'
        )
        self.assertEqual(_sign(TEST_SCALAR, b'test'), expected)

    def test_generation_rejects_zero_and_curve_order(self):
        with patch('salad_enrollment_key.os.urandom',
                   side_effect=[bytes(32), N.to_bytes(32, 'big'), TEST_SCALAR_BYTES]) as random:
            key = SaladEnrollmentKey()
        self.assertEqual([call.args for call in random.call_args_list], [(32,)] * 3)
        self.assertEqual(key.public_key, self.key.public_key)

    def test_spki_round_trip(self):
        encoded = self.key.public_key
        raw = base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4))
        self.assertEqual(raw, TEST_SPKI)
        self.assertEqual(base64.urlsafe_b64encode(raw).decode('ascii').rstrip('='), encoded)

    def test_fingerprint_stability(self):
        expected = hashlib.sha256(TEST_SPKI).hexdigest()
        with patch('salad_enrollment_key.os.urandom', return_value=TEST_SCALAR_BYTES):
            same_key = SaladEnrollmentKey()
        self.assertEqual(self.key.fingerprint, expected)
        self.assertEqual(same_key.fingerprint, expected)

    def test_private_scalar_is_absent_from_representations(self):
        public_payload = {'publicKey': self.key.public_key, 'fingerprint': self.key.fingerprint}
        for display in (repr(self.key), str(self.key), json.dumps(self.key, default=str),
                        json.dumps(public_payload), self.key.fingerprint_line(LEASE)):
            self.assertNotIn(str(TEST_SCALAR), display)
            self.assertNotIn(TEST_SCALAR_BYTES.hex(), display.lower())
            self.assertNotIn(base64.urlsafe_b64encode(TEST_SCALAR_BYTES).decode('ascii').rstrip('='), display)
        with self.assertRaises(TypeError):
            json.dumps(self.key)
        with self.assertRaises(TypeError):
            pickle.dumps(self.key)

    def test_fingerprint_line_exact_shape(self):
        self.assertEqual(self.key.fingerprint_line(LEASE),
                         f'{{"slipup_enrollment_key":"{self.key.fingerprint}","lease":"{LEASE}","v":1}}')

    def test_bad_lease_rejected(self):
        for lease in (LEASE.upper(), LEASE + '\n', '{' + LEASE + '}', LEASE.replace('-', ''),
                      LEASE[:-1] + 'g', '', None):
            with self.subTest(lease=lease), self.assertRaises(ValueError):
                self.key.fingerprint_line(lease)


if __name__ == '__main__':
    unittest.main()
