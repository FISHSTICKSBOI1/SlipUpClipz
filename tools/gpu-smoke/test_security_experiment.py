"""Zero-spend orchestration and external watchdog failure injection."""
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from security_experiment import ARTIFACTS, Experiment, costs, make_manifest, sha256


class ApiError(Exception):
    def __init__(self, status):
        self.status = status


class MockProvider:
    def __init__(self):
        self.pod = None
        self.calls = []
        self.create_error = None
        self.delete_error = None
        self.lookup_error = None
        self.residual = False
        self.delay = False

    def create(self, spec):
        self.calls.append(('POST',spec['name']))
        self.pod = {**spec,'id':'pod_fixture','status':'RUNNING','dataCenterId':spec['dataCenterIds'][0],
                    'globalNetworking':{'enabled':False},'compute_milliusd':890,'startedAt':'2026-11-14T12:00:00Z',
                    'createdAt':'1970-01-01T00:16:40Z',
                    'gpu':{**spec['gpu'],'memory':41,'vcpuCount':6}}
        if self.create_error:
            raise self.create_error
        return self.pod

    def inventory(self):
        return [self.pod] if self.pod else []

    def get(self, pod_id):
        self.calls.append(('GET',pod_id))
        if self.lookup_error:
            raise self.lookup_error
        return self.pod

    def delete(self, pod_id):
        self.calls.append(('DELETE',pod_id))
        if not self.delay:
            self.pod = None
        if self.delete_error:
            raise self.delete_error

    def residuals_clear(self, _name, _pod_id):
        return not self.residual


class SecurityExperimentTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.file = Path(directory.name) / 'run.sqlite'
        self.now = 1000
        self.controller = Experiment(self.file,lambda:self.now)
        self.watchdog = Experiment(self.file,lambda:self.now)
        self.addCleanup(self.controller.close)
        self.addCleanup(self.watchdog.close)
        self.api = MockProvider()
        root = Path(__file__).resolve().parents[2]
        self.artifacts = {name:(root / name).read_bytes() for name in ARTIFACTS}
        self.watchdog_bytes = Path(__file__).with_name('security_experiment.py').read_bytes()
        self.transport_bytes = Path(__file__).with_name('security_runpod_v2.py').read_bytes()
        self.manifest = make_manifest(region='EU-RO-1',artifacts={k:sha256(v) for k,v in self.artifacts.items()},
                                      ipv4='1.1.1.1',ipv6='2606:4700:4700::1111',port=8443,
                                      revision='a'*40,watchdog_hash=sha256(self.watchdog_bytes),
                                      transport_hash=sha256(self.transport_bytes),
                                      ssh_host_fingerprint='SHA256:'+'a'*43,
                                      quote={'compute':890,'disk':4,'extra_storage':0,'fees':0},expires_at=1300)
        # The addresses above are fixture values. No sockets are opened.
        self.digest = self.controller.plan(self.manifest)
        self.binding = {'run_id':self.manifest['run_id'],'digest':self.digest}

    def approve(self, **overrides):
        self.controller.approve(**{**self.binding,'expires_at':1250,'balance_milliusd':894,'auto_pay':False,
                                   'auto_top_up':False,'accepts_uncapped_cost':True,'emergency_console':True,
                                   'operator':'fixture','quote_checked_at':self.now,**overrides})

    def create(self, **overrides):
        return self.controller.create(self.api,**{**self.binding,'read_artifact':self.artifacts.__getitem__,
                                                  'watchdog_bytes':self.watchdog_bytes,
                                                  'transport_bytes':self.transport_bytes,**overrides})

    def start(self):
        self.approve()
        self.watchdog.tick(self.api)
        return self.create()

    def advance(self, seconds=10):
        self.now += seconds
        return self.watchdog.tick(self.api)

    def test_complete_zero_spend_dry_run(self):
        self.assertEqual(self.start(),'pod_fixture')
        phases = []
        self.assertTrue(self.controller.probe(self.api,lambda phase,pod,_:phases.append((phase,pod)) or True))
        self.assertEqual(phases,[('host','pod_fixture'),('worker','pod_fixture')])
        self.assertEqual(self.watchdog.tick(self.api),'deletion_uncertain')
        self.assertEqual(self.advance(),'deletion_uncertain')
        self.assertEqual(self.advance(),'deletion_confirmed')
        report = self.controller.report()
        self.assertFalse(report['provider_execution_fenced'])
        self.assertEqual(sum(cmd=='POST' for cmd,_ in self.api.calls),1)
        self.assertEqual(sum(cmd=='DELETE' for cmd,_ in self.api.calls),1)
        self.assertEqual(costs(890,4)['estimated_usd'][30],'0.447000')

    def test_approval_is_exact_single_use_and_requires_a_live_watchdog(self):
        for override in ({'digest':'0'*64},{'run_id':'stale'},{'auto_pay':True},{'balance_milliusd':893},
                         {'expires_at':999}):
            with self.assertRaises(ValueError):
                self.approve(**override)
        self.approve()
        with self.assertRaises(ValueError):
            self.create()
        self.watchdog.tick(self.api)
        for override in ({'watchdog_bytes':b'changed'},{'read_artifact':lambda _:b'changed'}):
            with self.assertRaises(ValueError):
                self.create(**override)
        with self.assertRaises(sqlite3.IntegrityError):
            self.controller.db.execute("UPDATE run SET manifest='{}'")
        self.create()
        with self.assertRaises(ValueError):
            self.create()
        self.assertEqual(sum(cmd=='POST' for cmd,_ in self.api.calls),1)

    def test_expired_approval_cannot_start_pod(self):
        self.approve()
        self.now = 1250
        self.watchdog.tick(self.api)
        with self.assertRaises(ValueError):
            self.create()
        self.assertEqual(self.api.calls,[])

    def test_probe_failure_crash_or_pod_failure_trigger_cleanup(self):
        self.start()
        self.assertFalse(self.controller.probe(self.api,lambda phase,*_:phase!='worker'))
        self.assertEqual(self.controller.report()['state'],'cleanup_requested')
        self.watchdog.tick(self.api)
        self.assertIn(('DELETE','pod_fixture'),self.api.calls)

    def test_failed_create_never_reissues_post_and_rediscovers_the_allocation(self):
        self.approve()
        self.watchdog.tick(self.api)
        self.api.create_error = TimeoutError()
        with self.assertRaises(RuntimeError):
            self.create()
        with self.assertRaises(ValueError):
            self.create()
        self.watchdog.tick(self.api)
        self.assertIn(('DELETE','pod_fixture'),self.api.calls)
        self.assertEqual(sum(cmd=='POST' for cmd,_ in self.api.calls),1)

    def test_controller_crash_watchdog_recovers_at_minute_twenty_in_a_new_process(self):
        self.start()
        code = '''
from security_experiment import Experiment, watch, identity_environment
import sys
from test_security_experiment import MockProvider
now=2200
def advance(_):
    global now
    now+=10
controller=Experiment(sys.argv[1],lambda:now)
assert controller.report()['state']=='created'
row,manifest=controller.state()
provider=MockProvider()
provider.create(dict(manifest['pod'],env=identity_environment(manifest,row['digest'])))
provider.calls.clear()
assert watch(controller,provider,sleep=advance)['state']=='deletion_confirmed'
assert ('DELETE','pod_fixture') in provider.calls
controller.close()
'''
        result = subprocess.run([sys.executable,'-B','-c',code,str(self.file)],cwd=Path(__file__).parent,
                                env={**os.environ,'PYTHONDONTWRITEBYTECODE':'1'},capture_output=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr.decode())
        self.now = 2210
        self.api.pod = None
        self.assertEqual(self.watchdog.tick(self.api),'deletion_confirmed')

    def test_stale_generation_stops_before_worker_phase(self):
        self.start()
        phases=[]
        def restart(phase,*_):
            phases.append(phase)
            self.api.pod['startedAt']='2026-11-14T12:01:00Z'
            return True
        self.assertFalse(self.controller.probe(self.api,restart))
        self.assertEqual(phases,['host'])
        self.watchdog.tick(self.api)
        self.assertIn(('DELETE','pod_fixture'),self.api.calls)

    def test_lost_delete_ack_delayed_observation_and_residual_storage(self):
        self.start()
        self.controller.cleanup('worker_crash')
        self.api.delay = True
        self.api.delete_error = TimeoutError()
        self.assertEqual(self.watchdog.tick(self.api),'deletion_uncertain')
        self.api.delay = False
        self.advance()
        self.assertEqual(sum(cmd=='DELETE' for cmd,_ in self.api.calls),2)
        self.api.residual = True
        self.assertEqual(self.advance(),'deletion_uncertain')
        self.api.residual = False
        self.assertEqual(self.advance(),'deletion_uncertain')
        self.assertEqual(self.advance(),'deletion_confirmed')

    def test_missing_permissions_outage_and_unknown_end_are_reported(self):
        self.start()
        self.controller.cleanup('network_lost')
        for status in (429,500,401,403):
            self.api.lookup_error = ApiError(status)
            self.assertEqual(self.advance(),'deletion_uncertain')
        self.assertEqual(self.advance(1800),'reconciliation_required')
        self.assertEqual(self.advance(),'reconciliation_required')
        report = self.controller.report()
        self.assertEqual({e['detail'] for e in report['events'] if str(e['detail']).startswith('http_')},
                         {'http_429','http_500','http_401','http_403'})
        self.assertFalse(report['provider_execution_fenced'])

    def test_different_pod_identity_is_never_deleted(self):
        self.start()
        self.api.pod['id'] = 'different'
        self.controller.cleanup('identity_changed')
        self.assertEqual(self.watchdog.tick(self.api),'deletion_uncertain')
        self.assertEqual(self.advance(1800),'reconciliation_required')
        self.assertFalse(any(cmd=='DELETE' for cmd,_ in self.api.calls))

    def test_single_404_and_stopped_container_are_not_terminal_proof(self):
        self.start()
        self.api.pod['status'] = 'EXITED'
        self.assertEqual(self.watchdog.tick(self.api),'cleanup_requested')
        self.api.pod = None
        self.assertEqual(self.advance(),'deletion_uncertain')
        self.assertEqual(self.advance(),'deletion_confirmed')
        self.assertFalse(self.controller.report()['provider_execution_fenced'])

    def test_unknown_creation_never_confirms_absence_or_retries_create(self):
        self.approve()
        self.watchdog.tick(self.api)
        def fail(_):
            raise ApiError(500)
        self.api.create = fail
        with self.assertRaises(RuntimeError):
            self.create()
        self.assertEqual(self.watchdog.tick(self.api),'deletion_uncertain')
        self.assertEqual(self.advance(1800),'reconciliation_required')
        self.assertIsNone(self.controller.report()['pod_id'])

    def test_late_create_ack_records_exact_pod_for_operator(self):
        self.approve()
        self.watchdog.tick(self.api)
        original = self.api.create
        def late(spec):
            self.assertEqual(self.advance(1800),'reconciliation_required')
            return original(spec)
        self.api.create = late
        with self.assertRaises(RuntimeError):
            self.create()
        self.assertEqual(self.controller.report()['state'],'reconciliation_required')
        self.assertEqual(self.controller.report()['pod_id'],'pod_fixture')
        self.assertIsNotNone(self.controller.report()['operator_action'])

    def test_watchdog_does_not_delete_during_normal_create_response_window(self):
        self.approve()
        self.watchdog.tick(self.api)
        original = self.api.create
        def visible_before_reply(spec):
            pod = original(spec)
            self.assertEqual(self.watchdog.tick(self.api),'creating')
            self.assertNotIn(('DELETE','pod_fixture'),self.api.calls)
            return pod
        self.api.create = visible_before_reply
        self.assertEqual(self.create(),'pod_fixture')


if __name__ == '__main__':
    unittest.main()
