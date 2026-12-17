"""Run the trusted smoke workload with no sockets on Linux x86-64."""

import ctypes
import errno
import os
import platform
import resource
import socket
import stat
import subprocess
import sys


class Filter(ctypes.Structure):
    _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint)]


class Program(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("filters", ctypes.POINTER(Filter))]


def deny_egress(unix_create=False):
    if sys.platform != "linux" or platform.machine() != "x86_64" or ctypes.sizeof(ctypes.c_void_p) != 8:
        raise RuntimeError("Linux x86-64 required")
    if os.geteuid() == 0:
        raise RuntimeError("Run as the unprivileged pilot user")
    # A child could use a socket received from its parent even if socket() is blocked.
    for fd in (0, 1, 2):
        if not (stat.S_ISFIFO(os.fstat(fd).st_mode) or stat.S_ISREG(os.fstat(fd).st_mode)
                or stat.S_ISCHR(os.fstat(fd).st_mode)):
            raise RuntimeError("Unsafe standard file descriptor")
    for entry in os.listdir("/proc/self/fd"):
        fd = int(entry)
        if fd > 2:
            try:
                os.close(fd)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise

    deny = 0x00050000 | errno.EPERM
    rules = [
        (0x20, 0, 0, 4),                    # seccomp_data.arch
        (0x15, 1, 0, 0xC000003E),          # AUDIT_ARCH_X86_64
        (0x06, 0, 0, deny),
        (0x20, 0, 0, 0),                    # seccomp_data.nr
        (0x35, 0, 1, 0x40000000),          # reject x32 and invalid negative numbers
        (0x06, 0, 0, deny),
    ]
    # socket(41) is denied for every domain in the default policy. The
    # experiment accepts only the AF_UNIX argument and returns immediately.
    if unix_create:
        rules.extend([
            (0x15, 0, 6, 41),               # only socket(), skip to other denies
            (0x20, 0, 0, 20),               # high word of args[0]
            (0x15, 0, 2, 0),
            (0x20, 0, 0, 16),               # low word of args[0]
            (0x15, 0, 1, socket.AF_UNIX),
            (0x06, 0, 0, 0x7FFF0000),
            (0x06, 0, 0, deny),
        ])
    # Includes connect, bind, all messaging and socketpair, even in the experiment.
    for number in (*range(41, 56), 101, 288, 299, 307, 310, 311, 425, 426, 427, 438):
        rules.extend([(0x15, 0, 1, number), (0x06, 0, 0, deny)])
    rules.append((0x06, 0, 0, 0x7FFF0000))  # SECCOMP_RET_ALLOW
    filters = (Filter * len(rules))(*(Filter(*rule) for rule in rules))
    program = Program(len(filters), filters)
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, *([ctypes.c_ulong] * 4)]
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if libc.prctl(38, 1, 0, 0, 0) or libc.prctl(22, 2, ctypes.addressof(program), 0, 0):
        raise OSError(ctypes.get_errno(), "Could not install egress filter")


def expect_denied(operation, *args):
    try:
        result = operation(*args)
    except OSError as error:
        if error.errno == errno.EPERM:
            return
        raise
    if isinstance(result, socket.socket):
        result.close()
    raise RuntimeError(f"Unexpected permitted socket operation: {operation.__name__}")


def probe(unix_create=False):
    for family in (socket.AF_INET, socket.AF_INET6, socket.AF_PACKET, socket.AF_NETLINK, socket.AF_VSOCK):
        expect_denied(socket.socket, family, socket.SOCK_STREAM)
    expect_denied(socket.socketpair, socket.AF_UNIX)
    if unix_create:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            expect_denied(connection.connect, "\0slipupclipz-probe")
            expect_denied(connection.bind, "\0slipupclipz-probe")
            expect_denied(connection.listen, 1)
            expect_denied(connection.sendmsg, [b"probe"])
            expect_denied(connection.recvmsg, 1)
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as connection:
            expect_denied(connection.sendto, b"probe", "\0slipupclipz-probe")
    else:
        expect_denied(socket.socket, socket.AF_UNIX, socket.SOCK_STREAM)
    libc = ctypes.CDLL(None, use_errno=True)
    for number in (425, 426, 427):
        if libc.syscall(number, 0, 0, 0, 0, 0, 0) != -1 or ctypes.get_errno() != errno.EPERM:
            raise RuntimeError("io_uring syscall was allowed")
    status = dict(line.split(":", 1) for line in open("/proc/self/status") if ":" in line)
    if status["NoNewPrivs"].strip() != "1" or status["Seccomp"].strip() != "2":
        raise RuntimeError("Kernel isolation missing")


if __name__ == "__main__":
    unix_create = sys.argv[1:2] == ["--unix-create"]
    if unix_create:
        del sys.argv[1]
    if sys.argv[1:] == ["--child-probe"]:
        probe(unix_create)
    else:
        deny_egress(unix_create)
        # In CUDA syscall tracing, the regular egress probe has already passed
        # in a separate process. Keep its intentional EPERM calls out of strace.
        if sys.argv[1:2] != ["--trace-cuda"]:
            probe(unix_create)
        if sys.argv[1:] == ["--probe"]:
            options = ["--unix-create"] if unix_create else []
            subprocess.run([sys.executable, "-B", "-I", __file__, *options, "--child-probe"],
                           check=True, timeout=10)
            print("egress-probe-ok", flush=True)
        elif len(sys.argv) >= 3 and sys.argv[1] == "--":
            os.execv(sys.argv[2], sys.argv[2:])
        elif sys.argv[1:] == ["--trace-cuda"]:
            os.execv(sys.executable, [sys.executable, "-I", "-", "--driver-ok"])
        else:
            raise SystemExit("Expected --probe or -- /absolute/program [args]")
