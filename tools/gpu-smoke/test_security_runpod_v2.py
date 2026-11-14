import contextlib
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from security_experiment import identity_environment
from security_runpod_v2 import ProviderError, RunpodV2
import test_security_experiment as fixtures
import unittest


class Server:
    def __init__(self, tls_context=None):
        self.calls = []
        self.pod = None
        self.replies = {}
        self.deleted = threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def handle_request(self):
                data = self.rfile.read(int(self.headers.get('Content-Length','0')))
                body = json.loads(data) if data else None
                owner.calls.append((self.command,self.path,self.headers.get('Authorization'),body))
                path = urlsplit(self.path).path
                status, value, content = owner.route(self.command,path,body)
                scripted = owner.replies.get((self.command,path))
                if scripted:
                    status, value, content = scripted.pop(0)
                if status == 'lost':
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return
                if status == 'timeout':
                    time.sleep(.3)
                    return
                self.send_response(status)
                self.send_header('Content-Type',content)
                if status == 307:
                    self.send_header('Location','https://127.0.0.1:1/v2/pods')
                if status == 429:
                    self.send_header('Retry-After','25')
                self.end_headers()
                if value is not None:
                    with contextlib.suppress(OSError):
                        self.wfile.write(value if isinstance(value,bytes) else json.dumps(value).encode())

            do_GET = do_POST = do_DELETE = handle_request

            def log_message(self,*_):
                pass

        self.http = ThreadingHTTPServer(('127.0.0.1',0),Handler)
        if tls_context:
            self.http.socket = tls_context.wrap_socket(self.http.socket,server_side=True)
        self.thread = threading.Thread(target=self.http.serve_forever,daemon=True)
        self.thread.start()

    def route(self,method,path,body):
        if method == 'POST' and path=='/v2/pods':
            mock = fixtures.MockProvider()
            pod = mock.create(body)
            self.pod = {**pod,'cost':.89,'future_field':'ignored',
                        'ssh':{'direct':{'host':'8.8.8.8','port':22022}},
                        'createdAt':getattr(self,'created_at',pod['createdAt'])}
            return 201,self.pod,'application/json'
        if path.startswith('/v2/pods/'):
            if method=='DELETE':
                result = (204,None,'application/json') if self.pod else (404,None,'application/json')
                self.pod = None
                self.deleted.set()
                return result
            return (200,self.pod,'application/json') if self.pod else (404,None,'application/json')
        field = {'/v2/pods':'pods','/v2/queued-pods':'queuedPods','/v2/network-volumes':'networkVolumes',
                 '/v2/global-volumes':'globalVolumes'}[path]
        return 200,{field:[self.pod] if self.pod and field=='pods' else [],
                    'pagination':{'hasNextPage':False,'nextCursor':None}},'application/json'

    def close(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()


class HttpIntegration(unittest.TestCase):
    def setUp(self):
        # Reuse the same manifest and journal fixtures without subclassing their test suite.
        self.fixture = fixtures.SecurityExperimentTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.server = Server()
        self.addCleanup(self.server.close)
        self.api = RunpodV2(self.server.http.server_port,'test-http-fixture',timeout=.15)
        self.fixture.api = self.api

    def test_http_full_run_and_idempotent_operator_delete(self):
        f=self.fixture
        f.start()
        self.assertTrue(f.controller.probe(self.api,lambda *_:True))
        self.api.delete('pod_fixture')  # Operator wins before watchdog pass.
        f.watchdog.tick(self.api)
        self.assertEqual(f.advance(),'deletion_confirmed')
        calls=self.server.calls
        posts=[call for call in calls if call[0]=='POST']
        self.assertEqual(len(posts),1)
        self.assertEqual(posts[0][:3],('POST','/v2/pods','Bearer test-http-fixture'))
        self.assertEqual(posts[0][3],{**f.manifest['pod'],'env':identity_environment(f.manifest,f.digest)})
        self.assertTrue(all(path.startswith('/v2/') and token=='Bearer test-http-fixture' for _,path,token,_ in calls))
        self.assertFalse(f.controller.report()['provider_execution_fenced'])

    def test_lost_create_and_delete_acks_recover_on_http(self):
        f=self.fixture
        f.approve()
        f.watchdog.tick(self.api)
        self.server.replies['POST','/v2/pods']=[('lost',None,'')]
        with self.assertRaisesRegex(RuntimeError,'uncertain'):
            f.create()
        self.assertIsNone(f.controller.report()['pod_id'])
        self.server.replies['DELETE','/v2/pods/pod_fixture']=[('lost',None,'')]
        f.watchdog.tick(self.api)
        self.assertEqual(f.controller.report()['pod_id'],'pod_fixture')
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_confirmed')
        self.assertEqual(sum(method=='POST' for method,*_ in self.server.calls),1)

    def test_wrong_identity_and_temporary_404(self):
        f=self.fixture
        f.start()
        f.controller.cleanup('operator')
        path='/v2/pods/pod_fixture'
        self.server.replies['GET',path]=[(404,None,'application/json'),
                                         (200,{**self.server.pod,'id':'wrong'},'application/json')]
        self.assertEqual(f.watchdog.tick(self.api),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertFalse(any(method=='DELETE' for method,*_ in self.server.calls))
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_confirmed')

    def test_status_parsing_timeouts_and_malformed_responses(self):
        path='/v2/pods/pod_fixture'
        for status,category in [(401,'unauthorized'),(403,'unauthorized'),(409,'unexpected_status'),
                                (429,'rate_limited'),(500,'provider_unavailable'),(503,'provider_unavailable'),
                                ('timeout','timeout')]:
            self.server.replies['GET',path]=[(status,None,'application/json')]
            with self.assertRaises(ProviderError) as failure:
                self.api.get('pod_fixture')
            self.assertEqual(failure.exception.category,category)
            self.assertEqual(failure.exception.retry_after,25 if status==429 else 0)
        for value,content,category in [(b'{}','text/plain','invalid_content_type'),
                                       (b'not json','application/json','invalid_json'),
                                       ({'name':'no-id'},'application/json','invalid_pod')]:
            self.server.replies['GET',path]=[(200,value,content)]
            with self.assertRaisesRegex(ProviderError,category):
                self.api.get('pod_fixture')
        self.assertIsNone(self.api.get('pod_fixture'))
        with self.assertRaisesRegex(ProviderError,'pod_absent'):
            self.api.delete('pod_fixture')

    def test_incomplete_inventory_and_rate_limit_do_not_confirm(self):
        f=self.fixture
        f.start()
        f.controller.cleanup('operator')
        self.server.pod = None
        path='/v2/pods'
        self.server.replies['GET',path]=[(429,None,'application/json'),(200,{'pods':[]},'application/json')]
        self.assertEqual(f.watchdog.tick(self.api),'deletion_uncertain')
        count=len(self.server.calls)
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(len(self.server.calls),count)
        self.assertEqual(f.advance(15),'deletion_uncertain')
        self.assertEqual(f.advance(1800),'reconciliation_required')
        self.assertIsNotNone(f.controller.report()['operator_action'])

    def test_create_rejection_and_timeout_never_retry(self):
        for response in [(409,None,'application/json'),('timeout',None,'')]:
            self.server.replies['POST','/v2/pods']=[response]
            with self.assertRaises(ProviderError):
                self.api.create(self.fixture.manifest['pod'])
        self.assertEqual(sum(method=='POST' for method,*_ in self.server.calls),2)

    def test_same_name_without_request_identity_is_never_adopted(self):
        f=self.fixture
        f.approve()
        f.watchdog.tick(self.api)
        self.server.replies['POST','/v2/pods']=[('lost',None,'')]
        with self.assertRaises(RuntimeError):
            f.create()
        self.server.pod['env']['SLIPUP_MANIFEST_SHA256']='0'*64
        f.watchdog.tick(self.api)
        self.assertIsNone(f.controller.report()['pod_id'])
        self.assertFalse(any(method=='DELETE' for method,*_ in self.server.calls))

    def test_all_inventory_pages_are_required(self):
        self.server.replies['GET','/v2/pods']=[
            (200,{'pods':[],'pagination':{'hasNextPage':True,'nextCursor':'opaque/+?'}},'application/json'),
            (200,{'pods':[],'pagination':{'hasNextPage':False,'nextCursor':None}},'application/json')]
        self.assertEqual(self.api.inventory(),[])
        self.assertIn('cursor=opaque%2F%2B%3F',self.server.calls[-1][1])

    def test_concurrent_operator_delete_after_exact_lookup(self):
        f=self.fixture
        f.start()
        f.controller.cleanup('operator')
        original=self.api._request
        def raced(method,path,expected,payload=None):
            if method=='DELETE':
                RunpodV2(self.server.http.server_port,'test-operator').delete(path.rsplit('/',1)[1])
            return original(method,path,expected,payload)
        self.api._request=raced
        self.assertEqual(f.watchdog.tick(self.api),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_uncertain')
        self.assertEqual(f.advance(),'deletion_confirmed')
        self.assertEqual([path for method,path,*_ in self.server.calls if method=='DELETE'],
                         ['/v2/pods/pod_fixture']*2)

    def test_watchdog_process_starts_and_reopens_the_journal(self):
        f=self.fixture
        f.start()
        self.server.pod['createdAt']=datetime.fromtimestamp(1000,timezone.utc).isoformat().replace('+00:00','Z')
        # Keep the inherited run within the wall clock deadline for the real process.
        now=int(time.time())
        f.controller.db.execute('UPDATE run SET started=?,last_time=?,requested=1',(now,now))
        self.server.pod['createdAt']=datetime.fromtimestamp(now,timezone.utc).isoformat().replace('+00:00','Z')
        script=Path(__file__).with_name('security_runpod_v2.py')
        for first in (True,False):
            with subprocess.Popen([sys.executable,'-B',str(script),str(f.file),str(self.server.http.server_port)],
                                  stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE) as child:
                child.stdin.write(b'test-http-watchdog\n')
                child.stdin.close()
                try:
                    if first:
                        self.assertTrue(self.server.deleted.wait(5))
                    else:
                        self.assertEqual(child.wait(timeout=26),0)
                        self.assertEqual(json.loads(child.stdout.read())['state'],'deletion_confirmed')
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=5)
        self.assertEqual(f.controller.report()['state'],'deletion_confirmed')


if __name__ == '__main__':
    unittest.main()
