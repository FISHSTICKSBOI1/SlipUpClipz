"""RunPod REST v2 protocol adapter with production activation withheld."""
import http.client
import argparse
import json
import os
import re
import socket
import ssl
import threading
import sys
import subprocess
import hmac
from hashlib import sha256 as hash_sha256
from pathlib import Path
from decimal import Decimal, ROUND_CEILING
from urllib.parse import urlencode

from security_experiment import Experiment, canonical, matches_request, sha256, valid_id, watch

LIVE_ORIGIN = 'https://api.runpod.io'
LIVE_ENABLED = False  # No CLI flag or environment variable can enable this checkpoint.


class ProviderError(Exception):
    def __init__(self, category, status=None, retry_after=0):
        super().__init__(category)
        self.category = category
        self.status = status
        self.retry_after = retry_after


def interrupt(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


class RunpodV2:
    def __init__(self, port, token, *, timeout=3):
        if (type(port) is not int or not 1 <= port <= 65535 or not isinstance(token, str) or
                not re.fullmatch(r'test-[A-Za-z0-9_-]{1,80}', token) or not 0 < timeout <= 5):
            raise ValueError('loopback fixture configuration required')
        self.port, self.token, self.timeout = port, token, timeout
        self.host, self.context = '127.0.0.1', None
        self.connect_timeout = timeout

    @classmethod
    def https_fixture(cls, port, token, *, ca_file, hostname='localhost', timeout=3):
        client = cls(port,token,timeout=timeout)
        if hostname not in ('localhost','127.0.0.1'):
            raise ValueError('loopback fixture hostname required')
        client.host = hostname
        client.context = ssl.create_default_context(cafile=ca_file)
        client.context.minimum_version = ssl.TLSVersion.TLSv1_2
        return client

    @classmethod
    def production(cls, *, origin, token, connect_timeout=3, read_timeout=3):
        if not LIVE_ENABLED:
            raise ProviderError('live_transport_disabled')
        if (origin != LIVE_ORIGIN or not isinstance(token,str) or
                not re.fullmatch(r'[A-Za-z0-9_.-]{1,256}',token) or
                not 0 < connect_timeout <= 5 or not 0 < read_timeout <= 5):
            raise ValueError('invalid production transport configuration')
        client = cls(443,'test-placeholder',timeout=read_timeout)
        client.host, client.token = 'api.runpod.io', token
        client.context = ssl.create_default_context()
        client.context.minimum_version = ssl.TLSVersion.TLSv1_2
        client.connect_timeout = connect_timeout
        return client

    def _request(self, method, path, expected, payload=None):
        if self.host not in ('127.0.0.1','localhost','api.runpod.io'):
            raise ProviderError('unapproved_origin')
        if self.host == 'api.runpod.io' and (not LIVE_ENABLED or self.context is None):
            raise ProviderError('live_transport_disabled')
        body = canonical(payload).encode() if payload is not None else None
        if self.context is None:
            conn = http.client.HTTPConnection(self.host,self.port,timeout=self.connect_timeout)
        else:
            conn = http.client.HTTPSConnection(self.host,self.port,timeout=self.connect_timeout,context=self.context)
            if self.host == 'localhost':
                # Preserve TLS hostname validation without relying on DNS/hosts.
                conn._create_connection = lambda _address,timeout,source: socket.create_connection(
                    ('127.0.0.1',self.port),timeout,source)
        deadline = None
        expired = threading.Event()
        try:
            conn.connect()
            sock = conn.sock
            sock.settimeout(self.timeout)
            def expire():
                expired.set()
                interrupt(sock)
            deadline = threading.Timer(self.timeout,expire)
            deadline.daemon = True
            deadline.start()
            conn.request(method,'/v2'+path,body,{'Authorization':'Bearer '+self.token,
                         'Accept':'application/json','Content-Type':'application/json'})
            with conn.getresponse() as response:
                status = response.status
                if status == 404 and method in ('GET','DELETE') and path.startswith('/pods/'):
                    if method == 'DELETE':
                        raise ProviderError('pod_absent',404)
                    return None
                if status != expected:
                    retry = response.getheader('Retry-After','')
                    retry_after = int(retry) if re.fullmatch(r'\d{1,8}',retry) else (60 if status == 429 else 0)
                    category = ('unauthorized' if status in (401,403) else 'rate_limited' if status == 429
                                else 'provider_unavailable' if status >= 500 else 'unexpected_status')
                    raise ProviderError(category,status,retry_after)
                if expected == 204:
                    return None
                if response.headers.get_content_type() != 'application/json':
                    raise ProviderError('invalid_content_type')
                raw = response.read(262145)
                if len(raw) > 262144:
                    raise ProviderError('oversized_response')
                value = json.loads(raw,parse_float=Decimal)
                if not isinstance(value,dict):
                    raise ProviderError('invalid_response')
                return value
        except ssl.SSLCertVerificationError:
            raise ProviderError('tls_certificate_rejected') from None
        except ssl.SSLError:
            raise ProviderError('tls_handshake_failed') from None
        except (OSError,http.client.HTTPException) as exc:
            raise ProviderError('timeout' if isinstance(exc,TimeoutError) or expired.is_set()
                                else 'connection_lost') from None
        except (ValueError,UnicodeError):
            raise ProviderError('invalid_json') from None
        finally:
            if deadline:
                deadline.cancel()
            conn.close()

    def _read(self,path):
        # Retry one transient transport failure. HTTP backoff belongs to the
        # durable watchdog; mutations never retry inside the transport.
        try:
            return self._request('GET',path,200)
        except ProviderError as exc:
            if exc.category != 'connection_lost':
                raise
            return self._request('GET',path,200)

    @staticmethod
    def pod(value):
        if (not valid_id(value.get('id')) or not isinstance(value.get('name'),str) or
                value.get('status') not in ('PROVISIONING','STARTING','RUNNING','EXITED','ERROR','TERMINATED')):
            raise ProviderError('invalid_pod')
        # Allow additional API fields, retaining only the ones needed locally.
        result = {field:value.get(field) for field in ('id','name','status','cloud','image','disk','dataCenterId',
                  'ports','globalNetworking','mounts','gpu','env','createdAt','startedAt','entrypoint','cmd','ssh')}
        rate = value.get('cost')
        if type(rate) in (int,Decimal) and 0 < rate < 10000:
            result['compute_milliusd'] = int((rate*1000).to_integral_value(rounding=ROUND_CEILING)) if isinstance(rate,Decimal) else rate*1000
        return result

    def create(self, spec):
        if self.host == 'api.runpod.io':
            raise ProviderError('approved_creation_required')
        return self.pod(self._request('POST','/pods',201,spec))

    def create_approved(self, experiment, run_id, digest):
        spec = experiment.consume_dispatch(run_id,digest)
        return self.pod(self._request('POST','/pods',201,spec))

    def get(self, pod_id):
        if not valid_id(pod_id):
            raise ValueError('invalid Pod ID')
        value = self._read('/pods/'+pod_id)
        return None if value is None else self.pod(value)

    def delete(self, pod_id):
        if self.host == 'api.runpod.io':
            raise ProviderError('approved_deletion_required')
        if not valid_id(pod_id):
            raise ValueError('invalid Pod ID')
        self._request('DELETE','/pods/'+pod_id,204)

    def delete_approved(self, experiment, pod_id):
        row,manifest = experiment.state()
        if row['state'] != 'delete_requested' or row['pod_id'] != pod_id or not valid_id(pod_id):
            raise ValueError('delete dispatch is not authorized')
        pod = self.get(pod_id)
        if pod is None:
            raise ProviderError('pod_absent',404)
        if pod['id'] != pod_id or not matches_request(pod,manifest,row['digest'],row['started']):
            raise ProviderError('invalid_pod')
        if pod['status'] == 'TERMINATED':
            return
        self._request('DELETE','/pods/'+pod_id,204)

    def _inventory(self, path, field, **filters):
        cursor, seen, rows = None,set(),[]
        for _ in range(5):
            query = dict(filters,limit=25)
            if cursor:
                query['cursor'] = cursor
            page = self._read(path+'?'+urlencode(query))
            items, pagination = page.get(field),page.get('pagination')
            if (not isinstance(items,list) or any(not isinstance(item,dict) or not valid_id(item.get('id'))
                                                   or not isinstance(item.get('name'),str) for item in items)
                    or not isinstance(pagination,dict) or type(pagination.get('hasNextPage')) is not bool):
                raise ProviderError('incomplete_inventory')
            rows.extend(items)
            if not pagination['hasNextPage']:
                return rows
            cursor = pagination.get('nextCursor')
            if not isinstance(cursor,str) or not 0 < len(cursor) <= 1024 or cursor in seen:
                raise ProviderError('incomplete_inventory')
            seen.add(cursor)
        raise ProviderError('incomplete_inventory')

    def inventory(self):
        return [self.pod(row) for row in self._inventory('/pods','pods',includeClusterPods='true')]

    def residuals_clear(self, _name, _pod_id):
        # Dedicated empty test account policy. Never delete volumes or queues.
        return not any([self._inventory('/queued-pods','queuedPods'),
                        self._inventory('/network-volumes','networkVolumes'),
                        self._inventory('/global-volumes','globalVolumes')])


def signed_report(report, key):
    if not isinstance(key, bytes) or len(key) != 32:
        raise ValueError('a separate 32-byte audit key is required')
    return {'report':report,'hmac_sha256':hmac.new(key,canonical(report).encode(),hash_sha256).hexdigest()}


def verify_report(envelope, key):
    return hmac.compare_digest(signed_report(envelope['report'],key)['hmac_sha256'],envelope['hmac_sha256'])


def launch_fixture_watchdog(journal, port, token, ca_file):
    """Start the independently restartable watchdog with synthetic credentials."""
    RunpodV2.https_fixture(port,token,ca_file=ca_file)
    child = subprocess.Popen(
        [sys.executable,'-E','-s','-B',str(Path(__file__).resolve()),str(Path(journal).resolve()),
         str(port),'--ca-file',str(Path(ca_file).resolve())],
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0,
        start_new_session=os.name != 'nt')
    try:
        with child.stdin:
            child.stdin.write((token+'\n').encode('ascii'))
    except OSError:
        child.kill()
        child.wait(timeout=5)
        raise ProviderError('watchdog_start_failed') from None
    child.stdin = None
    return child


def main():
    parser = argparse.ArgumentParser(description='Loopback-only security watchdog')
    parser.add_argument('journal')
    parser.add_argument('port',type=int)
    parser.add_argument('--ca-file')
    args = parser.parse_args()
    token = sys.stdin.readline(100).rstrip('\r\n')
    experiment = Experiment(args.journal)
    try:
        _, manifest = experiment.state()
        if (sha256(Path(__file__).read_bytes()) != manifest['transport_sha256'] or
                sha256(Path(__file__).with_name('security_experiment.py').read_bytes()) != manifest['watchdog_sha256']):
            raise ValueError('watchdog integrity mismatch')
        provider = (RunpodV2.https_fixture(args.port,token,ca_file=args.ca_file)
                    if args.ca_file else RunpodV2(args.port,token))
        print(canonical(watch(experiment,provider)),flush=True)
    finally:
        experiment.close()


if __name__ == '__main__':
    main()
