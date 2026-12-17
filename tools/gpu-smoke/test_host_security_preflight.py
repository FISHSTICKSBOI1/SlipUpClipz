import errno
import socket
import unittest
from unittest.mock import patch

import host_security_preflight as preflight


class ProbeTests(unittest.TestCase):
    def test_egress_requires_explicit_denial_for_both_families_and_transports(self):
        with patch.object(preflight.socket, 'socket', side_effect=PermissionError(errno.EPERM, 'denied')) as dial:
            self.assertEqual(preflight.worker_egress(('192.0.2.1', '2001:db8::1'), 8443), [errno.EPERM] * 4)
            self.assertEqual([call.args for call in dial.call_args_list], [
                (socket.AF_INET, socket.SOCK_STREAM), (socket.AF_INET6, socket.SOCK_STREAM),
                (socket.AF_INET, socket.SOCK_DGRAM), (socket.AF_INET6, socket.SOCK_DGRAM),
            ])

    def test_gpu_inventory_rejects_unobservable_processes(self):
        with patch.object(preflight.subprocess, 'run') as command:
            for result, count in [(b'', 0), (b'120, 3\n', 1)]:
                command.return_value.stdout = result
                self.assertEqual(preflight.gpu_inventory(), count)
            command.return_value.stdout = b'120, [Not Supported]\n'
            with self.assertRaisesRegex(RuntimeError, 'nvml_visibility_unavailable'):
                preflight.gpu_inventory()
