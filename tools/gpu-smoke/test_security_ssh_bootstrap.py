import base64
import contextlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import security_ssh_bootstrap as bootstrap


KEY = 'ssh-ed25519 ' + base64.b64encode(b'\0\0\0\x0bssh-ed25519\0\0\0\x20' + b'a'*32).decode()


class BootstrapTest(unittest.TestCase):
    def test_only_one_bare_public_key_is_accepted(self):
        self.assertEqual(bootstrap.authorized_key(KEY+'\n'),'restrict '+KEY+'\n')
        for supplied in ('', 'command="x" '+KEY, KEY+'\n'+KEY, KEY+' comment', KEY[:-1], 'private key'):
            with self.subTest(supplied=supplied), self.assertRaises(ValueError):
                bootstrap.authorized_key(supplied)

    def test_one_fresh_key_and_one_restricted_daemon(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)/'state'
            calls = []
            def command(argv, **_):
                calls.append(argv)
                if argv[0] == bootstrap.KEYGEN:
                    (state/'host.pub').write_text(KEY,encoding='ascii')

            output = io.StringIO()
            with patch.object(bootstrap,'STATE',state), patch.object(bootstrap,'PRIVSEP',Path(directory)/'privsep'), \
                    patch.object(bootstrap.os,'geteuid',return_value=0,create=True), patch.object(bootstrap.os,'umask'), \
                    patch.object(bootstrap.subprocess,'run',side_effect=command), patch.object(bootstrap.os,'execve') as execve, \
                    contextlib.redirect_stdout(output):
                bootstrap.run(KEY)
                with self.assertRaises(FileExistsError):
                    bootstrap.run(KEY)
            self.assertEqual([call[0] for call in calls], ['/usr/sbin/useradd',bootstrap.KEYGEN,bootstrap.SSHD])
            self.assertEqual(calls[2][1:],['-t','-f',str(state/'sshd_config')])
            self.assertEqual(execve.call_args.args[1],[bootstrap.SSHD,'-D','-e','-f',str(state/'sshd_config')])
            self.assertEqual(output.getvalue().strip(),KEY)
            self.assertEqual((state/'authorized_keys').read_text(),'restrict '+KEY+'\n')
            config = (state/'sshd_config').read_text().splitlines()
            for line in ('Port 22','AllowUsers slipup-pilot','PermitRootLogin no','PasswordAuthentication no',
                         'KbdInteractiveAuthentication no','DisableForwarding yes','PermitTTY no','PermitUserRC no'):
                self.assertIn(line,config)

    def test_non_root_fails_before_touching_state(self):
        with patch.object(bootstrap.os,'geteuid',return_value=65534,create=True), \
                patch.object(bootstrap.subprocess,'run') as command, self.assertRaises(ValueError):
            bootstrap.run(KEY)
        command.assert_not_called()
