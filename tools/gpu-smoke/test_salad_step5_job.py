import io
import json
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import salad_step5_job as job
from salad_enrollment_rehearsal import line


class Step5JobTests(unittest.TestCase):
    def test_explicit_stub_requires_rehearsal_entrypoint(self):
        with patch.dict(os.environ, {job.STUB: '1'}, clear=True):
            with patch.object(job, 'request') as network:
                out = io.StringIO()
                with redirect_stdout(out):
                    self.assertEqual(job.run(None, 0, line), 6)
                network.assert_not_called()
                self.assertEqual(json.loads(out.getvalue()), {'rehearsal': 'job_failed', 'code': 'stub_forbidden'})

    def test_rehearsal_refuses_live_markers_or_missing_opt_in(self):
        for env in ({}, {job.STUB: '1', 'SALAD_MACHINE_ID': ''},
                    {job.STUB: '1', 'SALAD_CONTAINER_INSTANCE_ID': 'fixture'},
                    {job.STUB: '1', 'TUNNEL_SERVICE_TOKEN_ID': 'fixture'},
                    {job.STUB: '1', 'SLIPUP_PILOT_ENROLL_HOST': 'fixture'}):
            with self.subTest(env_keys=sorted(env)), patch.dict(os.environ, env, clear=True):
                with patch.object(job, 'request') as network:
                    out = io.StringIO()
                    with redirect_stdout(out):
                        self.assertEqual(job.run(None, 0, line, rehearsal=True), 6)
                    network.assert_not_called()
                    self.assertEqual(json.loads(out.getvalue()), {'rehearsal': 'job_failed', 'code': 'stub_forbidden'})

    def test_request_failures_emit_fixed_enum_only(self):
        with patch.dict(os.environ, {'SLIPUP_PILOT_STARTUP_DEADLINE_MS': '2000000000000'}, clear=True):
            with patch.object(job, 'request', side_effect=ValueError('sensitive details')):
                out = io.StringIO()
                with redirect_stdout(out):
                    self.assertEqual(job.run(None, 0, line), 6)
                self.assertEqual(json.loads(out.getvalue()), {'rehearsal': 'job_failed', 'code': 'assignment_failed'})

    def test_expired_deadline_is_closed(self):
        with self.assertRaisesRegex(job.JobError, '^deadline$'):
            job.Deadline(1).left()


if __name__ == '__main__':
    unittest.main()
