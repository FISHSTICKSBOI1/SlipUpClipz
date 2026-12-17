import os
from pathlib import Path
import secrets
import ssl
import socketserver
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
import json
import time
import threading
import base64
import hashlib
from security_launch import rehearse, REMOTE_ROOT
from security_experiment import sha256

from security_runpod_v2 import ProviderError, RunpodV2, launch_fixture_watchdog, signed_report, verify_report
import test_security_experiment as fixtures
from test_security_runpod_v2 import Server


class ProductionGate(unittest.TestCase):
    def test_live_origin_is_disabled_even_with_configuration(self):
        with self.assertRaisesRegex(ProviderError,'live_transport_disabled'):
            RunpodV2.production(origin='https://api.runpod.io',token='synthetic')


@unittest.skipUnless(os.environ.get('CLOUD_AI_TEST_OPENSSL'),'existing OpenSSL executable required')
class HttpsIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.path = Path(directory.name)
        openssl = os.environ['CLOUD_AI_TEST_OPENSSL']

        def run(*args):
            subprocess.run([openssl,*args],cwd=cls.path,input=b'',capture_output=True,check=True,timeout=10)

        for name in ('ca','other'):
            run('req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','2',
                '-subj','/CN='+name,'-keyout',name+'.key','-out',name+'.pem')
        (cls.path/'index').touch()
        (cls.path/'serial').write_text('01\n')
        (cls.path/'ca.cnf').write_text('''
[ca]
default_ca=local
[local]
database=index
serial=serial
new_certs_dir=.
certificate=ca.pem
private_key=ca.key
default_md=sha256
policy=policy
x509_extensions=server
unique_subject=no
[policy]
commonName=supplied
[server]
basicConstraints=CA:FALSE
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost
''')
        for name in ('server','expired'):
            run('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
                '-subj','/CN=localhost','-keyout',name+'.key','-out',name+'.csr')
            validity = ['-startdate','20000101000000Z','-enddate','20010101000000Z'] if name=='expired' else ['-days','1']
            run('ca','-batch','-config','ca.cnf',*validity,'-in',name+'.csr','-out',name+'.pem')

    def server(self, name='server'):
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(self.path/(name+'.pem'),self.path/(name+'.key'))
        server = Server(tls)
        self.addCleanup(server.close)
        return server

    def client(self, server, ca='ca', hostname='localhost'):
        return RunpodV2.https_fixture(server.http.server_port,'test-https',ca_file=self.path/(ca+'.pem'),
                                      hostname=hostname,timeout=.5)

    def test_launch_composition_and_fail_closed_gates(self):
        for mode in ('success','missing_handoff','not_ready','wrong_key','probe_failure',
                     'wrong_image','missing_artifact','wrong_hash','expired','bad_approval'):
            with self.subTest(mode=mode):
                server=self.server()
                f=fixtures.SecurityExperimentTests()
                f.setUp()
                self.addCleanup(f.doCleanups)
                raw=b'\0\0\0\x0bssh-ed25519\0\0\0\x20'+b'a'*32
                key='ssh-ed25519 '+base64.b64encode(raw).decode()
                pin='SHA256:'+base64.b64encode(hashlib.sha256(raw).digest()).decode().rstrip('=')
                manifest=f.manifest
                manifest['network']['ssh_host_fingerprint']=pin
                if mode=='wrong_image':
                    manifest['pod']['image']+='bad'
                    with self.assertRaises(ValueError):
                        f.controller.plan(manifest)
                    continue
                alternate=f.file.with_name('composition.sqlite')
                from security_experiment import Experiment
                controller=Experiment(alternate,lambda:f.now)
                watchdog=Experiment(alternate,lambda:f.now)
                self.addCleanup(controller.close)
                self.addCleanup(watchdog.close)
                digest=controller.plan(manifest)
                approval=dict(run_id=manifest['run_id'],digest=digest,expires_at=1250,
                    balance_milliusd=894,auto_pay=False,auto_top_up=False,accepts_uncapped_cost=True,
                    emergency_console=True,operator='fixture',quote_checked_at=f.now)
                if mode=='expired':
                    approval['expires_at']=f.now
                if mode=='bad_approval':
                    approval['digest']='0'*64
                staging=Path(f.file.parent)/'staging'
                for name,binary in f.artifacts.items():
                    path=staging/name
                    path.parent.mkdir(parents=True,exist_ok=True)
                    if mode!='missing_artifact':
                        path.write_bytes(binary if mode!='wrong_hash' else b'bad')
                api=self.client(server)
                phases=[]
                testcase=self
                class SSHFixture:
                    def transfer(self,root,files,hashes):
                        testcase.assertEqual(root,REMOTE_ROOT)
                        testcase.assertEqual({k:sha256(v) for k,v in files.items()},hashes)
                    def run(self,argv,*,cwd):
                        testcase.assertEqual(cwd,REMOTE_ROOT)
                        testcase.assertTrue(argv[3].startswith(REMOTE_ROOT+'/tools/'))
                        phases.append(argv[4])
                        if argv[4]=='host':
                            testcase.assertEqual(argv[-1],REMOTE_ROOT+'/tests/cloud-ai/linux-cgroup-fixture.py')
                            return {'cgroup_fixture':'passed' if mode!='probe_failure' else 'failed',
                                    'euid':0,'provider_fence_proven':False}
                        return {'euid':65534,'provider_fence_proven':False,
                                'cuda':{'gpu_count':1,'allocated_bytes':1048576,'context_destroy_ack':True},
                                'compute_processes':{'before':0,'during':1,'after':0},
                                'egress':{'process':[1]*4,'child':[13]*4}}
                def connect(host,port,known):
                    testcase.assertEqual((host,port),('8.8.8.8',22022))
                    testcase.assertTrue(known.startswith('[8.8.8.8]:22022 ssh-ed25519 '))
                    return SSHFixture()
                def wait(_):
                    f.now+=10
                    watchdog.tick(api)
                audit=b'k'*32
                presented = key if mode!='wrong_key' else 'ssh-ed25519 '+base64.b64encode(raw[:-1]+b'b').decode()
                invoke=lambda:rehearse(controller,api,approval=approval,staging=staging,
                    start_watchdog=lambda: watchdog.tick(api) if mode!='not_ready' else None,
                    deliver_handoff=lambda _: mode!='missing_handoff',connect_ssh=connect,
                    verified_key=presented,audit_key=audit,wait=wait)
                if mode in ('missing_handoff','missing_artifact','wrong_hash','expired','bad_approval'):
                    with self.assertRaises((ValueError,FileNotFoundError)):
                        invoke()
                    self.assertEqual(server.calls,[])
                    continue
                result=invoke()
                self.assertTrue(verify_report(result,audit))
                report=result['report']
                if mode=='not_ready':
                    self.assertEqual(server.calls,[])
                    self.assertEqual(report['probe_outcome'],'inconclusive')
                else:
                    self.assertTrue(report['pod_removal_confirmed'])
                    self.assertEqual(sum(call[0]=='POST' for call in server.calls),1)
                    self.assertEqual(report['probe_outcome'],'local_observations_passed' if mode=='success' else 'inconclusive')
                    self.assertEqual(phases,['host','worker'] if mode=='success' else ['host'] if mode=='probe_failure' else [])

    def test_certificate_and_handshake_failures_fail_closed(self):
        server = self.server()
        cases = [self.client(server,ca='other'),self.client(server,hostname='127.0.0.1'),
                 self.client(self.server('expired'))]
        for client in cases:
            with self.assertRaisesRegex(ProviderError,'tls_certificate_rejected'):
                client.get('pod_fixture')
        class Plaintext(socketserver.BaseRequestHandler):
            def handle(self):
                self.request.recv(4096)
                self.request.sendall(b'HTTP/1.0 400 Plaintext\r\n\r\n')
        with socketserver.TCPServer(('127.0.0.1',0),Plaintext) as plain:
            thread=threading.Thread(target=plain.handle_request,daemon=True)
            thread.start()
            with self.assertRaisesRegex(ProviderError,'tls_handshake_failed'):
                RunpodV2.https_fixture(plain.server_address[1],'test-https',ca_file=self.path/'ca.pem').get('pod_fixture')
            thread.join(timeout=3)
        self.assertEqual(server.calls,[])

    def test_https_rejects_redirect_auth_failure_invalid_json_and_rate_limit(self):
        server = self.server()
        path = '/v2/pods/pod_fixture'
        client = self.client(server)
        for status, body, category in [(307,None,'unexpected_status'),(401,None,'unauthorized'),
                                        (429,None,'rate_limited'),(200,b'bad-json','invalid_json')]:
            server.replies['GET',path]=[(status,body,'application/json')]
            with self.assertRaisesRegex(ProviderError,category):
                client.get('pod_fixture')
        self.assertEqual(len(server.calls),4)

    def test_full_https_experiment_reopens_watchdog_and_signs_reconciled_report(self):
        server = self.server()
        f = fixtures.SecurityExperimentTests()
        f.setUp()
        self.addCleanup(f.doCleanups)
        f.api = self.client(server)
        with self.assertRaises(ValueError):
            f.api.create_approved(f.controller,**f.binding)
        self.assertEqual(server.calls,[])
        now=int(time.time())
        # Rebuild the fixture journal with a current expiring manifest before
        # arming a real independent watchdog.
        f.controller.close()
        f.watchdog.close()
        from security_experiment import Experiment
        f.file=f.file.with_name('live-clock-fixture.sqlite')
        f.controller=Experiment(f.file)
        f.watchdog=Experiment(f.file)
        self.addCleanup(f.controller.close)
        self.addCleanup(f.watchdog.close)
        f.manifest={**f.manifest,'expires_at':now+300}
        f.digest=f.controller.plan(f.manifest)
        f.binding={**f.binding,'digest':f.digest}
        f.approve(expires_at=now+180,quote_checked_at=now)
        server.created_at=datetime.fromtimestamp(now,timezone.utc).isoformat().replace('+00:00','Z')
        first=launch_fixture_watchdog(f.file,server.http.server_port,'test-https-watchdog',self.path/'ca.pem')
        self.addCleanup(self.close_watchdog,first)
        deadline=time.monotonic()+6
        while f.controller.state()[0]['armed_until'] <= time.time() and time.monotonic()<deadline:
            time.sleep(.05)
        self.assertEqual(f.create(),'pod_fixture')
        with self.assertRaises(ValueError):
            f.api.create_approved(f.controller,**f.binding)
        path = '/v2/pods/pod_fixture'
        server.replies['GET',path]=[('lost',None,'')]
        server.replies['DELETE',path]=[('lost',None,'')]
        phases=[]
        self.assertTrue(f.controller.probe(f.api,lambda phase,*_:phases.append(phase) or True))
        self.assertEqual(phases,['host','worker'])
        self.assertTrue(server.deleted.wait(12))
        first.kill()
        first.wait(timeout=5)
        child=launch_fixture_watchdog(f.file,server.http.server_port,'test-https-watchdog',self.path/'ca.pem')
        self.addCleanup(self.close_watchdog,child)
        out,err=child.communicate(timeout=26)
        self.assertEqual(child.returncode,0,err.decode())
        report=json.loads(out)
        self.assertTrue(report['pod_removal_confirmed'])
        self.assertFalse(report['provider_execution_fenced'])
        key=secrets.token_bytes(32)
        signed=signed_report(report,key)
        self.assertTrue(verify_report(signed,key))
        self.assertFalse(verify_report({**signed,'report':{**report,'pod_id':'other'}},key))
        self.assertEqual(sum(call[0]=='POST' for call in server.calls),1)

    @staticmethod
    def close_watchdog(child):
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)
        child.stdout.close()
        child.stderr.close()

    def test_lost_create_recovers_and_wrong_identity_blocks_delete(self):
        server = self.server()
        f = fixtures.SecurityExperimentTests()
        f.setUp()
        self.addCleanup(f.doCleanups)
        f.api = self.client(server)
        f.approve()
        f.watchdog.tick(f.api)
        server.replies['POST','/v2/pods']=[('lost',None,'')]
        with self.assertRaisesRegex(RuntimeError,'uncertain'):
            f.create()
        path='/v2/pods/pod_fixture'
        server.replies['GET',path]=[(200,{**server.pod,'id':'wrong'},'application/json')]
        f.watchdog.tick(f.api)
        self.assertNotIn('DELETE',[call[0] for call in server.calls])
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_confirmed')
        self.assertEqual(sum(call[0]=='POST' for call in server.calls),1)

    def test_takeover_uses_pre_create_handoff_after_computer_loss(self):
        server = self.server()
        f = fixtures.SecurityExperimentTests()
        f.setUp()
        self.addCleanup(f.doCleanups)
        f.api = self.client(server)
        # Copy only non-secret information before any create attempt. The
        # operator never sees the journal, the provider token, or the Pod ID.
        handoff = json.loads(json.dumps(f.controller.operator_handoff()))
        self.assertIsNone(handoff['pod_id'])
        self.assertIsNone(handoff['started'])
        f.approve()
        f.watchdog.tick(f.api)
        server.replies['POST','/v2/pods']=[('lost',None,'')]
        with self.assertRaisesRegex(RuntimeError,'uncertain'):
            f.create()
        f.controller.close()
        f.watchdog.close()
        operator = RunpodV2.https_fixture(server.http.server_port,'test-independent-operator',
                                          ca_file=self.path/'ca.pem')
        clean = operator.inventory()[0]
        unrelated = [
            {**clean,'id':'other','name':handoff['name']+'-extra'},
            {**clean,'id':'lookalike','env':{'SLIPUP_EXPERIMENT_ID':handoff['run_id']}},
        ]
        required = {'SLIPUP_EXPERIMENT_ID':handoff['run_id'],'SLIPUP_MANIFEST_SHA256':handoff['digest']}
        self.assertEqual(clean['env'],required)
        # Simulated console comparisons, using only the handoff and what a
        # separately authenticated operator sees in provider inventory.
        candidates = [p for p in unrelated + [clean] if (
            p['name'] == handoff['name'] and p['env'] == required and p['cloud'] == 'SECURE' and
            p['image'] == handoff['image'] and p['dataCenterId'] == handoff['region'] and
            p['disk'] == handoff['disk_gb'] and p['gpu']['id'] == handoff['gpu'] and
            p['gpu']['count'] == handoff['gpu_count'] and not any(p['mounts'].values()) and
            handoff['planned_at']-10 <= datetime.fromisoformat(
                p['createdAt'].replace('Z','+00:00')).timestamp() <= handoff['latest_start'])]
        self.assertEqual(len(candidates),1)
        pod_id = candidates[0]['id']
        self.assertEqual(operator.get(pod_id)['env'],required)
        operator.delete(pod_id)
        for _ in range(2):
            self.assertIsNone(operator.get(pod_id))
            self.assertEqual(operator.inventory(),[])
            self.assertTrue(operator.residuals_clear(handoff['name'],pod_id))
        self.assertEqual([p for m,p,*_ in server.calls if m=='DELETE'],['/v2/pods/pod_fixture'])
