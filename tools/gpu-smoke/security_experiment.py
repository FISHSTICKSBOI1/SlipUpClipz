"""Offline-only security experiment orchestration. No real provider transport."""
import hashlib
import ipaddress
import json
import re
import sqlite3
import time
import uuid
from contextlib import contextmanager
from datetime import datetime
from decimal import Decimal


IMAGE = 'nvidia/cuda@sha256:2c8193530ecc423e0f123d0c85b68a15d1395adcddabfc943e2523dbfde172e1'
ARTIFACTS = ('tools/gpu-smoke/host_security_preflight.py', 'tests/cloud-ai/linux-cgroup-fixture.py',
             'netlify/lib/cloud-ai/provider/linux-cgroup-launch.py')
GPU = 'NVIDIA GeForce RTX 4090'
FINAL = ('deletion_confirmed', 'reconciliation_required')
RETRY_SECONDS = 10
CREATE_OBSERVATION_GRACE_SECONDS = 15


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False)


def sha256(value):
    return hashlib.sha256(value).hexdigest()


def costs(compute, disk, extra_storage=0, fees=0):
    # Inputs are integer thousandths of a USD. Fees are one-time.
    if any(type(value) is not int or not 0 <= value <= 10000 for value in (compute, disk, extra_storage, fees)):
        raise ValueError('invalid quote')
    rate = Decimal(compute + disk + extra_storage) / 1000
    return {'hourly_usd': str(rate), 'one_hour_credit_usd': str(rate),
            'estimated_usd': {m: str((rate * m / 60 + Decimal(fees) / 1000).quantize(Decimal('.000001')))
                              for m in (10, 15, 20, 25, 30, 40)}}


def make_manifest(*, region, artifacts, ipv4, ipv6, port, revision, watchdog_hash, transport_hash, quote, expires_at,
                  ssh_host_fingerprint, run_id=None):
    if not re.fullmatch(r'[A-Z0-9]+(?:-[A-Z0-9]+)+', region) or not re.fullmatch(r'[a-f0-9]{40}', revision):
        raise ValueError('invalid region or revision')
    if set(artifacts) != set(ARTIFACTS) or not all(re.fullmatch(r'[a-f0-9]{64}', h)
                                                 for h in [*artifacts.values(),watchdog_hash,transport_hash]):
        raise ValueError('invalid artifact inventory')
    v4, v6 = ipaddress.IPv4Address(ipv4), ipaddress.IPv6Address(ipv6)
    if not v4.is_global or not v6.is_global or type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError('invalid canary')
    if set(quote) != {'compute','disk','extra_storage','fees'} or quote['extra_storage'] != 0 or quote['compute'] <= 0:
        raise ValueError('unsupported quote')
    price = costs(**quote)
    if Decimal(price['hourly_usd']) > 1 or Decimal(price['estimated_usd'][30]) > Decimal('.50'):
        raise ValueError('quote exceeds planning limits')
    if type(expires_at) is not int:
        raise ValueError('invalid expiry')
    if not re.fullmatch(r'SHA256:[A-Za-z0-9+/]{43}',ssh_host_fingerprint):
        raise ValueError('invalid SSH host fingerprint')
    run_id = uuid.uuid4().hex if run_id is None else run_id
    if not isinstance(run_id,str) or not re.fullmatch(r'[a-f0-9]{32}',run_id):
        raise ValueError('invalid experiment ID')
    return {'version':1,'mode':'synthetic-host-security','run_id':run_id,'expires_at':expires_at,
            'pod':{'name':'slipup-security-'+run_id,'cloud':'SECURE','image':IMAGE,'disk':30,
                   'dataCenterIds':[region],'gpu':{'id':GPU,'count':1,'minRamPerGpu':35,'minVcpuCountPerGpu':4,'minCudaVersion':'12.6'},
                   'ports':['22/tcp'],'globalNetworking':False,'startSsh':False,'startJupyter':False,'mounts':{}},
            'artifacts':dict(artifacts),'probe_revision':revision,'controller_revision':revision,
            'watchdog_sha256':watchdog_hash,'transport_sha256':transport_hash,
            'quote_milliusd':dict(quote),'max_hourly_milliusd':1000,
            'target_total_milliusd':500,'runtime_minutes':15,'cleanup_seconds':1200,'deadline_seconds':1800,
            'credential_refs':['runpod-create','runpod-watchdog','pilot-ssh-client','pinned-pod-host-key'],
            'network':{'management':'pinned-direct-ssh','ssh_host_fingerprint':ssh_host_fingerprint,
                       'canary':[str(v4),str(v6),port,'tcp','udp']},
            'request_identity':'run_id_and_manifest_sha256_in_environment',
            'stop_conditions':['probe_failure','identity_mismatch','rate_mismatch','unsafe_capability','deadline']}


class Experiment:
    """One dedicated database per run. The controller and watchdog share no memory."""
    def __init__(self, filename, clock=time.time, monotonic=time.monotonic):
        self.db = sqlite3.connect(filename, isolation_level=None, timeout=2)
        self.db.row_factory = sqlite3.Row
        self.clock = clock
        self.monotonic = monotonic
        self.initial_wall = clock()
        self.initial_monotonic = monotonic()
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.executescript('''
          CREATE TABLE IF NOT EXISTS run (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), manifest TEXT NOT NULL, digest TEXT NOT NULL,
            state TEXT NOT NULL, pod_id TEXT, generation TEXT, started INTEGER, last_time INTEGER NOT NULL,
            armed_until INTEGER NOT NULL DEFAULT 0, requested INTEGER NOT NULL DEFAULT 0,
            last_attempt INTEGER, absence_at INTEGER, result TEXT, probe_started INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at INTEGER, action TEXT, detail TEXT);
          CREATE TRIGGER IF NOT EXISTS immutable_manifest BEFORE UPDATE OF manifest,digest ON run
            BEGIN SELECT RAISE(ABORT,'immutable manifest'); END;
          CREATE TRIGGER IF NOT EXISTS immutable_pod BEFORE UPDATE OF pod_id ON run
          WHEN OLD.pod_id IS NOT NULL AND NEW.pod_id IS NOT OLD.pod_id
            BEGIN SELECT RAISE(ABORT,'immutable Pod binding'); END;
        ''')

    def close(self):
        self.db.close()

    @contextmanager
    def transaction(self):
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self.db.execute('COMMIT')
        except BaseException:
            self.db.execute('ROLLBACK')
            raise

    def plan(self, manifest):
        v4,v6,port,*_ = manifest['network']['canary']
        expected = make_manifest(region=manifest['pod']['dataCenterIds'][0],artifacts=manifest['artifacts'],
                                 ipv4=v4,ipv6=v6,port=port,revision=manifest['probe_revision'],
                                 watchdog_hash=manifest['watchdog_sha256'],transport_hash=manifest['transport_sha256'],
                                 quote=manifest['quote_milliusd'],
                                 expires_at=manifest['expires_at'],run_id=manifest['run_id'],
                                 ssh_host_fingerprint=manifest['network']['ssh_host_fingerprint'])
        if canonical(manifest) != canonical(expected):
            raise ValueError('unexpected manifest configuration')
        raw = canonical(manifest)
        digest = sha256(raw.encode())
        with self.transaction():
            self.db.execute('INSERT INTO run(singleton,manifest,digest,state,last_time) VALUES(1,?,?,?,?)',
                            (raw,digest,'planned',int(self.clock())))
            self.event(int(self.clock()), 'planned')
        return digest

    def state(self):
        row = self.db.execute('SELECT * FROM run WHERE singleton=1').fetchone()
        if not row or sha256(row['manifest'].encode()) != row['digest']:
            raise ValueError('missing or corrupt manifest')
        return row, json.loads(row['manifest'])

    def event(self, now, action, detail=None):
        self.db.execute('INSERT INTO audit(at,action,detail) VALUES(?,?,?)',(now,action,detail))

    def timestamp(self, row):
        current = int(self.clock())
        elapsed_wall = int(self.initial_wall + self.monotonic() - self.initial_monotonic)
        now = max(current,elapsed_wall,row['last_time'])
        self.db.execute('UPDATE run SET last_time=?',(now,))
        if current < row['last_time']:
            self.event(now,'clock_rollback')
            if row['started'] is not None:
                self.db.execute('UPDATE run SET requested=1')
        return now

    def approve(self, *, run_id, digest, expires_at, balance_milliusd, auto_pay, auto_top_up,
                accepts_uncapped_cost, emergency_console, operator, quote_checked_at):
        with self.transaction():
            row, manifest = self.state()
            now = self.timestamp(row)
            rate = Decimal(costs(**manifest['quote_milliusd'])['one_hour_credit_usd'])
            if (row['state'] != 'planned' or digest != row['digest'] or run_id != manifest['run_id'] or
                    type(expires_at) is not int or not now < expires_at <= manifest['expires_at'] or
                    auto_pay is not False or auto_top_up is not False or accepts_uncapped_cost is not True or
                    emergency_console is not True or not isinstance(operator,str) or
                    not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',operator) or
                    type(quote_checked_at) is not int or not now-300 <= quote_checked_at <= now or
                    expires_at > quote_checked_at+300 or
                    type(balance_milliusd) is not int or balance_milliusd < rate * 1000):
                raise ValueError('approval or budget rejected')
            self.db.execute('UPDATE run SET state=?,result=?',('authorized',str(expires_at)))
            self.event(now,'authorized',canonical({'expires_at':expires_at,'balance_milliusd':balance_milliusd,
                                                  'operator':operator,'quote_checked_at':quote_checked_at,
                                                  'auto_pay':False,'auto_top_up':False,'accepts_uncapped_cost':True,
                                                  'emergency_console':True}))

    def create(self, provider, *, run_id, digest, read_artifact, watchdog_bytes, transport_bytes):
        with self.transaction():
            row, manifest = self.state()
            now = self.timestamp(row)
            if (row['state'] != 'authorized' or manifest['run_id'] != run_id or row['digest'] != digest or
                    now >= int(row['result']) or now >= row['armed_until'] or now != int(self.clock())):
                raise ValueError('single-use approval or watchdog unavailable')
            if (sha256(watchdog_bytes) != manifest['watchdog_sha256'] or
                    sha256(transport_bytes) != manifest['transport_sha256'] or
                    any(sha256(read_artifact(name)) != checksum for name,checksum in manifest['artifacts'].items())):
                raise ValueError('artifact integrity mismatch')
            self.db.execute('UPDATE run SET state=?,started=?',('creating',now))
            self.event(now,'create_requested')
            started = now
        try:
            spec = {**manifest['pod'],'env':identity_environment(manifest,digest)}
            dispatch = getattr(provider,'create_approved',None)
            pod = dispatch(self,run_id,digest) if dispatch else provider.create(spec)
            if not matches_request(pod,manifest,digest,started):
                raise ValueError('create identity mismatch')
            with self.transaction():
                row, _ = self.state()
                now = self.timestamp(row)
                if row['pod_id'] not in (None,pod['id']):
                    raise ValueError('create binding conflict')
                self.db.execute('UPDATE run SET pod_id=?,state=CASE WHEN state=? THEN ? ELSE state END',
                                (pod['id'],'creating','created'))
                self.event(now,'created',pod['id'])
                if row['state'] in FINAL:
                    self.event(now,'late_create_ack_operator_must_reconcile',pod['id'])
            if row['state'] in FINAL:
                raise ValueError('late create acknowledgement')
            if not matching_spec(pod,manifest):
                raise ValueError('allocated specification mismatch')
            return pod['id']
        except Exception as exc:
            self.cleanup('create_uncertain',safe_error(exc))
            raise RuntimeError('create failed or uncertain') from None

    def consume_dispatch(self, run_id, digest):
        with self.transaction():
            row,manifest = self.state()
            now = self.timestamp(row)
            if (row['state'] != 'creating' or row['requested'] or row['digest'] != digest or
                    manifest['run_id'] != run_id or now >= row['armed_until'] or now >= int(row['result']) or
                    now != int(self.clock()) or
                    self.db.execute("SELECT 1 FROM audit WHERE action='create_dispatched'").fetchone()):
                raise ValueError('create dispatch is not authorized')
            self.event(now,'create_dispatched')
            return {**manifest['pod'],'env':identity_environment(manifest,digest)}

    def abandon_before_create(self):
        with self.transaction():
            row,_ = self.state()
            if row['state'] == 'authorized':
                self.db.execute("UPDATE run SET state='reconciliation_required', result=NULL")
                self.event(self.timestamp(row),'approval_abandoned_before_create')

    def probe(self, provider, run_phase):
        try:
            row, manifest = self.state()
            if row['state'] != 'created':
                raise ValueError('probe already started or unavailable')
            pod = provider.get(row['pod_id'])
            if (not matches_request(pod,manifest,row['digest'],row['started']) or not matching_spec(pod,manifest) or
                    pod['id'] != row['pod_id'] or pod.get('status') != 'RUNNING' or not valid_generation(pod)):
                raise ValueError('probe identity mismatch')
            generation = pod['startedAt']
            for phase in ('host','worker'):
                with self.transaction():
                    row,_ = self.state()
                    now = self.timestamp(row)
                    expected = 'created' if phase == 'host' else 'running'
                    if (row['state'] != expected or (phase == 'host' and row['probe_started']) or
                            row['requested'] or now >= row['armed_until'] or
                            now >= row['started'] + manifest['cleanup_seconds']):
                        raise ValueError('probe no longer authorized')
                    self.db.execute('UPDATE run SET state=?,probe_started=1,generation=?',('running',generation))
                    self.event(now,'probe_started',phase)
                if run_phase(phase,pod['id'],manifest) is not True:
                    raise ValueError('probe failed')
                observed = provider.get(pod['id'])
                if (not matches_request(observed,manifest,row['digest'],row['started']) or
                        not matching_spec(observed,manifest) or observed['id'] != pod['id'] or
                        observed.get('status') != 'RUNNING' or observed.get('startedAt') != generation):
                    raise ValueError('probe generation changed')
                with self.transaction():
                    current,_=self.state()
                    now=self.timestamp(current)
                    if current['state'] != 'running' or current['requested'] or now >= current['armed_until'] or (
                            now >= current['started'] + manifest['cleanup_seconds']):
                        raise ValueError('probe finished after stop')
                    self.event(now,'probe_passed',phase)
        except Exception as exc:
            self.cleanup('probe_failed',safe_error(exc))
            return False
        self.cleanup('probe_finished')
        return True

    def cleanup(self, reason, detail=None):
        with self.transaction():
            row,_ = self.state()
            now = self.timestamp(row)
            if row['started'] is not None and row['state'] not in FINAL:
                self.db.execute('UPDATE run SET requested=1,state=?',('cleanup_requested',))
                self.event(now,reason,detail)

    def tick(self, provider):
        # Bound the underlying adapter operations separately before any live use.
        with self.transaction():
            row, manifest = self.state()
            now = self.timestamp(row)
            if row['state'] in FINAL:
                return row['state']
            self.db.execute('UPDATE run SET armed_until=?',(now+30,))
            if row['armed_until'] <= now:
                self.event(now,'watchdog_armed')
            if row['started'] is None:
                return row['state']
            # A normal POST may already be visible in inventory before its
            # response arrives. Leave its bounded transport time to bind it.
            # Explicit failure bypasses this grace; a dead controller cannot
            # extend it by restarting or by sending another POST.
            if (row['state'] == 'creating' and not row['requested'] and
                    now < row['started'] + CREATE_OBSERVATION_GRACE_SECONDS and now <= int(self.clock())):
                return row['state']
            expired = now >= row['started'] + manifest['deadline_seconds']
            if now < row['retry_at']:
                if expired:
                    self.db.execute("UPDATE run SET state='reconciliation_required'")
                    self.event(now,'reconciliation_required','provider_retry_window')
                    return 'reconciliation_required'
                return row['state']
            due = (row['requested'] or row['state'] in ('delete_requested','deletion_uncertain') or
                   now >= row['started'] + manifest['cleanup_seconds'] or now > int(self.clock()))
            if row['last_attempt'] is not None and now < row['last_attempt'] + RETRY_SECONDS and not expired and not (
                    due and row['state'] == 'cleanup_requested'):
                return row['state']
            self.db.execute('UPDATE run SET last_attempt=?',(now,))
            self.event(now,'reconciliation_started' if due else 'monitor_started')
        try:
            return self.reconcile(provider,manifest,due,expired)
        except Exception as exc:
            return self.outcome('reconciliation_required' if expired else 'deletion_uncertain',
                                safe_error(exc),reset_absence=True,retry_after=getattr(exc,'retry_after',0))

    def outcome(self, state, detail=None, reset_absence=False, retry_after=0):
        with self.transaction():
            row,_ = self.state()
            if row['state'] in FINAL:
                return row['state']
            now = self.timestamp(row)
            self.db.execute('UPDATE run SET state=?,absence_at=CASE WHEN ? THEN NULL ELSE absence_at END,'
                            'retry_at=MAX(retry_at,?)',(state,reset_absence,now+retry_after))
            self.event(now,state,detail)
        return state

    def reconcile(self, provider, manifest, due, expired):
        row,_ = self.state()
        name, pod_id = manifest['pod']['name'], row['pod_id']
        related = []
        if not pod_id:
            related = [p for p in provider.inventory() if p.get('name') == name or p.get('id') == pod_id]
            if len(related) > 1 or any(p.get('name') != name or (pod_id and p.get('id') != pod_id) for p in related):
                raise ValueError('inventory identity conflict')
            if not pod_id and related:
                candidate = related[0]
                if (not matches_request(candidate,manifest,row['digest'],row['started']) or
                        not matching_spec(candidate,manifest,check_rate=False)):
                    raise ValueError('unexpected Pod at experiment name')
                with self.transaction():
                    current,_ = self.state()
                    if current['pod_id'] not in (None,candidate['id']) or current['state'] in FINAL:
                        raise ValueError('Pod binding conflict')
                    pod_id = candidate['id']
                    self.db.execute('UPDATE run SET pod_id=?,requested=1',(pod_id,))
                    self.event(self.timestamp(current),'rediscovered',pod_id)
                    due = True
            if not pod_id:
                return self.outcome('reconciliation_required' if expired else 'deletion_uncertain',
                                    'creation_unresolved')
            # Inventory association locates a candidate. Recheck the exact ID
            # below and never allow a newly discovered attempt to run probes.
        pod = provider.get(pod_id)
        if pod is not None and (pod.get('id') != pod_id or not matches_request(pod,manifest,row['digest'],row['started'])):
            raise ValueError('lookup identity conflict')
        terminal = pod is None or pod.get('status') == 'TERMINATED'
        if not due and terminal:
            self.cleanup('unexpected_disappearance')
            return 'cleanup_requested'
        if not due:
            if (pod.get('status') not in ('PROVISIONING','STARTING','RUNNING') or not matching_spec(pod,manifest) or
                    (row['generation'] and pod.get('startedAt') != row['generation'])):
                self.cleanup('unsafe_pod_observation')
                return 'cleanup_requested'
            with self.transaction():
                self.event(self.timestamp(self.state()[0]),'pod_observed',pod.get('status'))
            return row['state']
        if terminal:
            related = [p for p in provider.inventory() if p.get('name') == name or p.get('id') == pod_id]
        if terminal and not related and provider.residuals_clear(name,pod_id) is True:
            with self.transaction():
                current,_ = self.state()
                if current['state'] in FINAL:
                    return current['state']
                now = self.timestamp(current)
                if current['absence_at'] is not None and now >= current['absence_at'] + RETRY_SECONDS:
                    self.db.execute('UPDATE run SET state=?',('deletion_confirmed',))
                    self.event(now,'deletion_confirmed','provider_resource_only')
                    return 'deletion_confirmed'
                if current['absence_at'] is None:
                    self.db.execute('UPDATE run SET absence_at=?',(now,))
                    self.event(now,'first_absence_observed')
        elif not terminal:
            state = self.outcome('delete_requested',pod_id,reset_absence=True)
            if state in FINAL:
                return state
            delete = getattr(provider,'delete_approved',None)
            if delete:
                delete(self,pod_id)
            else:
                provider.delete(pod_id)
            with self.transaction():
                self.event(self.timestamp(self.state()[0]),'delete_acknowledged',pod_id)
        else:
            return self.outcome('reconciliation_required' if expired else 'deletion_uncertain',
                                'inventory_or_residuals_unresolved',reset_absence=True)
        return self.outcome('reconciliation_required' if expired else 'deletion_uncertain',
                            'operator_verify_exact_pod_and_residuals' if expired else 'awaiting_corroboration')

    def report(self):
        row,manifest = self.state()
        events = [dict(event) for event in self.db.execute('SELECT * FROM audit ORDER BY seq')]
        return {'digest':row['digest'],'pod_id':row['pod_id'],'state':row['state'],
                'cleanup_at':row['started']+manifest['cleanup_seconds'] if row['started'] is not None else None,
                'delete_deadline':row['started']+manifest['deadline_seconds'] if row['started'] is not None else None,
                'operator_action':('Verify the exact experiment in the provider console, permanently delete it '
                                   'if present, and inspect queued requests and attached storage.')
                                  if (row['state']=='reconciliation_required' and row['started'] is not None or
                                      row['state']=='deletion_uncertain' and row['pod_id'] is None) else None,
                'pod_removal_confirmed':row['state']=='deletion_confirmed',
                'worker_credentials_revoked':False,'execution_authorization_invalidated':False,
                'provider_execution_fenced':False,'events':events}

    def operator_handoff(self):
        """Non-secret recovery record for a second device, even before create."""
        row,manifest = self.state()
        planned_at = self.db.execute("SELECT at FROM audit WHERE action='planned'").fetchone()[0]
        return {'run_id':manifest['run_id'],'digest':row['digest'],'pod_id':row['pod_id'],
                'name':manifest['pod']['name'],'region':manifest['pod']['dataCenterIds'][0],
                'image':manifest['pod']['image'],'gpu':manifest['pod']['gpu']['id'],
                'gpu_count':manifest['pod']['gpu']['count'],'disk_gb':manifest['pod']['disk'],
                'planned_at':planned_at,'started':row['started'],'latest_start':manifest['expires_at'],
                'cleanup_seconds':manifest['cleanup_seconds'],'deadline_seconds':manifest['deadline_seconds']}


def valid_id(value):
    return isinstance(value,str) and re.fullmatch(r'[A-Za-z0-9_-]{1,80}',value) is not None


def valid_generation(pod):
    value = pod.get('startedAt')
    return isinstance(value,str) and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z',value) is not None


def identity_environment(manifest,digest):
    return {'SLIPUP_EXPERIMENT_ID':manifest['run_id'],'SLIPUP_MANIFEST_SHA256':digest}


def matches_request(pod, manifest, digest, started):
    if (not isinstance(pod,dict) or not valid_id(pod.get('id')) or pod.get('name') != manifest['pod']['name']
            or pod.get('cloud') != 'SECURE' or pod.get('env') != identity_environment(manifest,digest)):
        return False
    try:
        created = pod['createdAt']
        if not isinstance(created,str) or not created.endswith('Z'):
            return False
        timestamp = datetime.fromisoformat(created[:-1]+'+00:00').timestamp()
        return started-10 <= timestamp <= started+manifest['deadline_seconds']
    except (KeyError,ValueError,OverflowError):
        return False


def watch(experiment, provider, *, poll_seconds=2, sleep=time.sleep):
    """Run outside the controller. Restart with the same protected journal."""
    while True:
        state = experiment.tick(provider)
        if state in FINAL:
            return experiment.report()
        row, manifest = experiment.state()
        if row['started'] is None and row['last_time'] >= manifest['expires_at']:
            return experiment.report()
        sleep(poll_seconds)


def matching_spec(pod, manifest, check_rate=True):
    if not isinstance(pod,dict):
        return False
    spec = manifest['pod']
    gpu = pod.get('gpu') or {}
    rate = pod.get('compute_milliusd')
    return (pod.get('name') == spec['name'] and pod.get('cloud') == 'SECURE' and pod.get('image') == IMAGE and
            pod.get('disk') == 30 and pod.get('dataCenterId') in spec['dataCenterIds'] and
            pod.get('ports') == spec['ports'] and pod.get('globalNetworking') == {'enabled':False} and
            isinstance(pod.get('mounts'),dict) and not any(pod['mounts'].values()) and
            gpu.get('id') == GPU and gpu.get('count') == 1 and
            type(gpu.get('memory')) is int and gpu['memory'] >= 35 and
            type(gpu.get('vcpuCount')) is int and gpu['vcpuCount'] >= 4 and
            (not check_rate or (type(rate) is int and 0 < rate <= manifest['quote_milliusd']['compute'])))


def safe_error(exc):
    code = getattr(exc,'status',None)
    if type(code) is int and 400 <= code <= 599:
        return 'http_'+str(code)
    category = getattr(exc,'category',None)
    if category in ('timeout','connection_lost','invalid_content_type','oversized_response',
                    'invalid_response','invalid_json','invalid_pod','incomplete_inventory'):
        return category
    return 'timeout' if isinstance(exc,TimeoutError) else 'identity_or_provider_unavailable'
