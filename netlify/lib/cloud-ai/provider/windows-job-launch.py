"""Trusted local synthetic launcher. Fixed entry point, no shell expansion."""
import ctypes as ct
from ctypes import wintypes as w
import json
import msvcrt
import os
import subprocess
import sys
import time


class Startup(ct.Structure):
    _fields_ = [('cb', w.DWORD), ('strings', w.LPWSTR * 3), ('dimensions', w.DWORD * 8),
                ('show', w.WORD), ('reserved_size', w.WORD), ('reserved', ct.c_void_p),
                ('stdin', w.HANDLE), ('stdout', w.HANDLE), ('stderr', w.HANDLE),
                ('attributes', ct.c_void_p)]


class Process(ct.Structure):
    _fields_ = [('handle', w.HANDLE), ('thread', w.HANDLE), ('pid', w.DWORD), ('tid', w.DWORD)]


class Limits(ct.Structure):
    _fields_ = [('user_times', ct.c_int64 * 2), ('flags', w.DWORD),
                ('working_set', ct.c_size_t * 2), ('process_limit', w.DWORD),
                ('affinity', ct.c_size_t), ('priority', w.DWORD), ('scheduling', w.DWORD),
                ('io', ct.c_uint64 * 6), ('memory', ct.c_size_t * 4)]


class Accounting(ct.Structure):
    _fields_ = [('times', ct.c_int64 * 4), ('faults', w.DWORD), ('total', w.DWORD),
                ('active', w.DWORD), ('terminated', w.DWORD)]


def api(name, result, *args):
    fn = getattr(ct.WinDLL('kernel32', use_last_error=True), name)
    fn.restype, fn.argtypes = result, args
    return fn


ptr, size, handle, dword = ct.c_void_p, ct.c_size_t, w.HANDLE, w.DWORD
create_job = api('CreateJobObjectW', handle, ptr, w.LPCWSTR)
set_job = api('SetInformationJobObject', w.BOOL, handle, ct.c_int, ptr, dword)
query_job = api('QueryInformationJobObject', w.BOOL, handle, ct.c_int, ptr, dword, ptr)
terminate_job = api('TerminateJobObject', w.BOOL, handle, w.UINT)
init_attributes = api('InitializeProcThreadAttributeList', w.BOOL, ptr, dword, dword, ptr)
update_attribute = api('UpdateProcThreadAttribute', w.BOOL, ptr, dword, size, ptr, size, ptr, ptr)
delete_attributes = api('DeleteProcThreadAttributeList', None, ptr)
create_process = api('CreateProcessW', w.BOOL, w.LPCWSTR, w.LPWSTR, ptr, ptr, w.BOOL,
                     dword, ptr, w.LPCWSTR, ptr, ptr)
proc_times = api('GetProcessTimes', w.BOOL, handle, ptr, ptr, ptr, ptr)
wait = api('WaitForSingleObject', dword, handle, dword)
exit_code = api('GetExitCodeProcess', w.BOOL, handle, ptr)
close = api('CloseHandle', w.BOOL, handle)


def require(result):
    if not result:
        raise ct.WinError(ct.get_last_error())
    return result


def account(job):
    info = Accounting()
    require(query_job(job, 1, ct.byref(info), ct.sizeof(info), None))
    return info


def run(marker, deadline_ms, executable, args):
    deadline = time.monotonic() + max(0, int(deadline_ms) / 1000 - time.time())
    job = require(create_job(None, None))
    process = Process()
    try:
        limits = Limits()
        limits.flags = 0x2000  # KILL_ON_JOB_CLOSE. No breakaway options.
        require(set_job(job, 9, ct.byref(limits), ct.sizeof(limits)))
        length = size()
        init_attributes(None, 2, 0, ct.byref(length))
        attributes = ct.create_string_buffer(length.value)
        require(init_attributes(attributes, 2, 0, ct.byref(length)))
        try:
            with open(os.devnull, 'wb') as devnull:
                handles = (handle * 3)(msvcrt.get_osfhandle(0), msvcrt.get_osfhandle(1),
                                       msvcrt.get_osfhandle(devnull.fileno()))
                for inherited in handles:
                    os.set_handle_inheritable(inherited, True)
                jobs = (handle * 1)(job)
                # Atomically assigns the worker to the Job Object at creation.
                require(update_attribute(attributes, 0, 0x2000D, jobs, ct.sizeof(jobs), None, None))
                require(update_attribute(attributes, 0, 0x20002, handles, ct.sizeof(handles), None, None))
                startup = Startup(cb=ct.sizeof(Startup), attributes=ct.addressof(attributes))
                startup.dimensions[7] = 0x100  # STARTF_USESTDHANDLES
                startup.stdin, startup.stdout, startup.stderr = handles
                command = ct.create_unicode_buffer(subprocess.list2cmdline([executable, *args]))
                environment = ct.create_unicode_buffer('SystemRoot=' + os.environ['SystemRoot'] + '\0\0')
                if time.monotonic() >= deadline or os.path.exists(marker):
                    return {'outcome': 'stopped_before_start'}
                require(create_process(executable, command, None, None, True, 0x08080400,
                                       environment, os.path.dirname(executable), ct.byref(startup),
                                       ct.byref(process)))
        finally:
            delete_attributes(attributes)

        created, exited, kernel, user = (ct.c_uint64() for _ in range(4))
        require(proc_times(process.handle, ct.byref(created), ct.byref(exited), ct.byref(kernel), ct.byref(user)))
        outcome = 'stopped'
        while time.monotonic() < deadline and not os.path.exists(marker):
            result = wait(process.handle, 20)
            if result == 0:
                # Job accounting and short-lived subprocess teardown may lag
                # the primary process signal. Give them a bounded drain.
                drain_by = min(deadline, time.monotonic() + 0.25)
                info = account(job)
                while info.active and time.monotonic() < drain_by and not os.path.exists(marker):
                    time.sleep(0.01)
                    info = account(job)
                outcome = 'exited' if info.active == 0 else 'descendants_stopped'
                break
            if result != 258:  # WAIT_TIMEOUT
                raise RuntimeError('worker wait failed')
        if outcome != 'exited':
            require(terminate_job(job, 125))
        stop_by = time.monotonic() + 2
        info = account(job)
        while info.active and time.monotonic() < stop_by:
            time.sleep(0.02)
            info = account(job)
        if info.active or wait(process.handle, 2000) != 0:
            raise RuntimeError('worker job not empty')
        status = dword()
        require(exit_code(process.handle, ct.byref(status)))
        return {'outcome': outcome, 'pid': process.pid, 'created': str(created.value),
                'exitCode': status.value, 'members': info.total, 'active': info.active}
    finally:
        if process.thread:
            close(process.thread)
        if process.handle:
            close(process.handle)
        close(job)


if __name__ == '__main__':
    try:
        # Worker stdout is separate. The worker cannot inherit this control stream.
        result = run(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:])
        print(json.dumps(result), file=sys.stderr, flush=True)
    except (KeyError, OSError, RuntimeError, ValueError):
        sys.exit(1)
