"""RunPod REST v2 protocol adapter. This checkpoint accepts loopback only."""
import http.client
import argparse
import json
import re
import socket
import threading
import sys
from pathlib import Path
from decimal import Decimal, ROUND_CEILING
from urllib.parse import urlencode

from security_experiment import Experiment, canonical, sha256, valid_id, watch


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

    def _request(self, method, path, expected, payload=None):
        body = canonical(payload).encode() if payload is not None else None
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=self.timeout)
        deadline = None
        expired = threading.Event()
        try:
            conn.connect()
            sock = conn.sock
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
        except (OSError,http.client.HTTPException) as exc:
            raise ProviderError('timeout' if isinstance(exc,TimeoutError) or expired.is_set()
                                else 'connection_lost') from None
        except (ValueError,UnicodeError):
            raise ProviderError('invalid_json') from None
        finally:
            if deadline:
                deadline.cancel()
            conn.close()

    @staticmethod
    def pod(value):
        if (not valid_id(value.get('id')) or not isinstance(value.get('name'),str) or
                value.get('status') not in ('PROVISIONING','STARTING','RUNNING','EXITED','ERROR','TERMINATED')):
            raise ProviderError('invalid_pod')
        # Allow additional API fields, retaining only the ones needed locally.
        result = {field:value.get(field) for field in ('id','name','status','cloud','image','disk','dataCenterId',
                  'ports','globalNetworking','mounts','gpu','env','createdAt','startedAt','entrypoint','cmd')}
        rate = value.get('cost')
        if type(rate) in (int,Decimal) and 0 < rate < 10000:
            result['compute_milliusd'] = int((rate*1000).to_integral_value(rounding=ROUND_CEILING)) if isinstance(rate,Decimal) else rate*1000
        return result

    def create(self, spec):
        return self.pod(self._request('POST','/pods',201,spec))

    def get(self, pod_id):
        if not valid_id(pod_id):
            raise ValueError('invalid Pod ID')
        value = self._request('GET','/pods/'+pod_id,200)
        return None if value is None else self.pod(value)

    def delete(self, pod_id):
        if not valid_id(pod_id):
            raise ValueError('invalid Pod ID')
        self._request('DELETE','/pods/'+pod_id,204)

    def _inventory(self, path, field, **filters):
        cursor, seen, rows = None,set(),[]
        for _ in range(5):
            query = dict(filters,limit=25)
            if cursor:
                query['cursor'] = cursor
            page = self._request('GET',path+'?'+urlencode(query),200)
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


def main():
    parser = argparse.ArgumentParser(description='Loopback-only security watchdog')
    parser.add_argument('journal')
    parser.add_argument('port',type=int)
    args = parser.parse_args()
    token = sys.stdin.readline(100).rstrip('\r\n')
    experiment = Experiment(args.journal)
    try:
        _, manifest = experiment.state()
        if (sha256(Path(__file__).read_bytes()) != manifest['transport_sha256'] or
                sha256(Path(__file__).with_name('security_experiment.py').read_bytes()) != manifest['watchdog_sha256']):
            raise ValueError('watchdog integrity mismatch')
        print(canonical(watch(experiment,RunpodV2(args.port,token))),flush=True)
    finally:
        experiment.close()


if __name__ == '__main__':
    main()
