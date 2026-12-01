"""Run as root on a disposable Linux dev host with an existing cgroup v2 mount."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import uuid


HELPER = Path(__file__).resolve().parents[2] / 'netlify/lib/cloud-ai/provider/linux-cgroup-launch.py'


class CgroupTest(unittest.TestCase):
    def launch(self, root, marker, worker, seconds=5):
        return subprocess.Popen([sys.executable, '-I', '-B', str(HELPER), str(marker),
                                 str(int((time.time() + seconds) * 1000)), str(root), str(uuid.uuid4()),
                                 '65534', '65534', sys.executable, '-I', '-c', worker],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def test_real_cgroup_lifecycle(self):
        root = Path('/sys/fs/cgroup') / ('slipupclipz-test-' + uuid.uuid4().hex)
        root.mkdir(mode=0o700)
        with tempfile.TemporaryDirectory() as temp:
            marker = Path(temp) / 'stop'
            cases = [
                ('exited', 'import os; print(os.getuid(), flush=True)', False, 5),
                ('descendants_stopped', "import os,time; child=os.fork(); "
                 "exec('if not child:\\n os.setsid()\\n time.sleep(30)'); os._exit(23)", False, 5),
                ('stopped', 'import time; print("running",flush=True); time.sleep(30)', True, 5),
                ('stopped', 'import time; time.sleep(30)', False, 1),
            ]
            try:
                for expected, worker, cancel, seconds in cases:
                    with self.subTest(expected=expected), self.launch(root, marker, worker, seconds) as process:
                        if cancel:
                            self.assertEqual(process.stdout.readline(), b'running\n')
                            marker.touch()
                        output, stderr = process.communicate(timeout=10)
                        evidence = json.loads(stderr)
                        self.assertEqual(evidence['outcome'], expected)
                        self.assertEqual(evidence['active'], 0)
                        if expected == 'exited':
                            self.assertEqual(output, b'65534\n')
                            self.assertEqual(evidence['exitCode'], 0)
                        if expected == 'descendants_stopped':
                            self.assertEqual(evidence['exitCode'], 23)
                        self.assertFalse(any(child.is_dir() for child in root.iterdir()))
                        if cancel:
                            marker.unlink()
            finally:
                root.rmdir()

    def test_refuses_non_cgroup(self):
        with tempfile.TemporaryDirectory() as temp, self.launch(temp,Path(temp) / 'stop','raise SystemExit(0)') as process:
            output, receipt = process.communicate(timeout=5)
            self.assertEqual(process.returncode,1)
            self.assertEqual(output+receipt,b'')

    def test_unprivileged_worker_cannot_open_cgroup_controls(self):
        root = Path('/sys/fs/cgroup') / ('slipupclipz-test-' + uuid.uuid4().hex)
        root.mkdir(mode=0o700)
        worker = f"""
import os
from pathlib import Path
status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
assert os.getuid() == 65534 and not os.getgroups()
assert int(status['CapEff'], 16) == 0 and status['NoNewPrivs'].strip() == '1'
cgroup = Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1])
assert cgroup.parent == Path({str(root)!r})
for control in (cgroup / 'cgroup.procs', cgroup / 'cgroup.kill', cgroup.parent / 'cgroup.procs'):
    try:
        fd = os.open(control, os.O_WRONLY)
    except PermissionError:
        continue
    os.close(fd)
    raise SystemExit(44)
"""
        try:
            with tempfile.TemporaryDirectory() as temp, self.launch(root, Path(temp) / 'stop', worker) as process:
                _, receipt = process.communicate(timeout=10)
                proof = json.loads(receipt)
                self.assertEqual(proof['outcome'], 'exited')
                self.assertEqual(proof['exitCode'], 0)
                self.assertEqual(proof['active'], 0)
        finally:
            root.rmdir()

    def test_lost_helper_leaves_occupied_group_and_no_receipt(self):
        root = Path('/sys/fs/cgroup') / ('slipupclipz-test-' + uuid.uuid4().hex)
        root.mkdir(mode=0o700)
        try:
            with tempfile.TemporaryDirectory() as temp, self.launch(
                    root, Path(temp) / 'stop', 'import time; print("running",flush=True); time.sleep(15)') as process:
                self.assertEqual(process.stdout.readline(), b'running\n')
                group, = [child for child in root.iterdir() if child.is_dir()]
                process.kill()
                process.wait(timeout=5)
                try:
                    self.assertIn('populated 1', (group / 'cgroup.events').read_text())
                    self.assertEqual(process.stderr.read(), b'')
                finally:
                    # The independent fixture owner cleans up its own group.
                    (group / 'cgroup.kill').write_text('1')
                    process.communicate(timeout=5)
                    deadline = time.monotonic() + 2
                    while 'populated 1' in (group / 'cgroup.events').read_text() and time.monotonic() < deadline:
                        time.sleep(.02)
                    group.rmdir()
        finally:
            root.rmdir()


if __name__ == '__main__':
    unittest.main()
