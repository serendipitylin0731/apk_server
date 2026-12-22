"""Windows x64 service supervisor and worker lockdown. No profile is created."""

import ctypes as c
import importlib
import importlib.machinery
import importlib.util
import os
from pathlib import Path
import socket
import subprocess
import sys
import zipfile


HANDLE = PTR = c.c_void_p
DWORD, SIZE, BOOL, STRING = c.c_uint32, c.c_size_t, c.c_int, c.c_wchar_p
kernel = c.WinDLL("kernel32", use_last_error=True)
security = c.WinDLL("advapi32", use_last_error=True)
ref = c.byref


def api(dll, name, result, *args):
    function = getattr(dll, name)
    function.argtypes = args
    function.restype = result
    return function


def check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())
    return ok


close = api(kernel, "CloseHandle", BOOL, HANDLE)


class SidAttributes(c.Structure):
    _fields_ = [("sid", PTR), ("attributes", DWORD)]


class SecurityAttributes(c.Structure):
    _fields_ = [("length", DWORD), ("descriptor", PTR), ("inherit", BOOL)]


class ProcessInfo(c.Structure):
    _fields_ = [("process", HANDLE), ("thread", HANDLE), ("pid", DWORD), ("tid", DWORD)]


class Startup(c.Structure):
    _fields_ = [
        ("cb", DWORD), ("reserved", STRING), ("desktop", STRING), ("title", STRING),
        ("x", DWORD), ("y", DWORD), ("width", DWORD), ("height", DWORD),
        ("x_count", DWORD), ("y_count", DWORD), ("fill", DWORD), ("flags", DWORD),
        ("show", c.c_uint16), ("size", c.c_uint16), ("reserved2", PTR),
        ("stdin", HANDLE), ("stdout", HANDLE), ("stderr", HANDLE),
    ]


class JobLimits(c.Structure):
    _fields_ = [
        ("times", c.c_uint64 * 2), ("flags", DWORD), ("minimum", SIZE), ("maximum", SIZE),
        ("count", DWORD), ("affinity", SIZE), ("priority", DWORD), ("schedule", DWORD),
        ("io", c.c_uint64 * 6), ("process_memory", SIZE), ("job_memory", SIZE), ("peak", SIZE * 2),
    ]


def process_token(access=8):
    handle = HANDLE()
    check(api(security, "OpenProcessToken", BOOL, HANDLE, DWORD, PTR)(-1, access, ref(handle)))
    return handle


def sid(value):
    result = PTR()
    check(api(security, "ConvertStringSidToSidW", BOOL, STRING, PTR)(value, ref(result)))
    return result


def token_sid(token, logon=False):
    # TOKEN_USER starts with one SID_AND_ATTRIBUTES. TOKEN_GROUPS has a count
    # and alignment padding before the first (and only) logon SID.
    buffer = c.create_string_buffer(512)
    query = api(security, "GetTokenInformation", BOOL, HANDLE, DWORD, PTR, DWORD, PTR)
    check(query(token, 28 if logon else 1, buffer, len(buffer), ref(DWORD())))
    result = STRING()
    convert = api(security, "ConvertSidToStringSidW", BOOL, PTR, PTR)
    check(convert(PTR.from_buffer(buffer, 8 if logon else 0), ref(result)))
    return result.value


def restricted(token, identities):
    restrictions = (SidAttributes * len(identities))(*(SidAttributes(sid(item), 0) for item in identities))
    result = HANDLE()
    create = api(security, "CreateRestrictedToken", BOOL, HANDLE, DWORD, DWORD, PTR, DWORD, PTR, DWORD, PTR, PTR)
    check(create(token, 1, 0, None, 0, None, len(restrictions), restrictions, ref(result)))  # DISABLE_MAX_PRIVILEGE
    low = SidAttributes(sid("S-1-16-4096"), 0x20)
    set_token = api(security, "SetTokenInformation", BOOL, HANDLE, DWORD, PTR, DWORD)
    check(set_token(result, 25, ref(low), c.sizeof(low) + 12))  # TokenIntegrityLevel
    return result


def private_directory(directory, owner, identity):
    # Explicit, non-inherited DACL on this new directory only. The worker is
    # low-integrity and has a fresh restricting SID for every instance.
    acl = f"D:P(A;OICI;FA;;;{owner})(A;OICI;FA;;;SY)(A;OICI;FA;;;{identity})S:(ML;OICI;NW;;;LW)"
    descriptor = PTR()
    convert = api(security, "ConvertStringSecurityDescriptorToSecurityDescriptorW", BOOL, STRING, DWORD, PTR, PTR)
    check(convert(acl, 1, ref(descriptor), None))
    attributes = SecurityAttributes(c.sizeof(SecurityAttributes), descriptor, False)
    check(api(kernel, "CreateDirectoryW", BOOL, STRING, PTR)(str(directory), ref(attributes)))


def private_job():
    job = check(api(kernel, "CreateJobObjectW", HANDLE, PTR, STRING)(None, None))
    configure = api(kernel, "SetInformationJobObject", BOOL, HANDLE, DWORD, PTR, DWORD)
    # KILL_ON_JOB_CLOSE, ACTIVE_PROCESS, PROCESS_MEMORY and JOB_MEMORY.
    budget = int(os.environ.pop("APK_PREVIEW_MEMORY_BYTES"))
    if budget <= 0:
        raise RuntimeError("isolation memory budget")
    limits = JobLimits(flags=0x2000 | 0x08 | 0x100 | 0x200, count=1, process_memory=budget, job_memory=budget)
    check(configure(job, 9, ref(limits), c.sizeof(limits)))
    check(configure(job, 4, ref(DWORD(0xff)), 4))  # No clipboard or desktop access.
    rate = (DWORD * 2)(0x05, max(1, 3000 // (os.cpu_count() or 1)))
    check(configure(job, 15, rate, c.sizeof(rate)))  # Hard cap of about 30% of one CPU.
    return job


def supervise():
    if c.sizeof(JobLimits) != 144 or c.sizeof(Startup) != 104:
        raise RuntimeError("unsupported Windows architecture")
    kernel.SetErrorMode(kernel.GetErrorMode() | 0x8003)
    token = process_token(0x8b)
    owner = token_sid(token)
    identity = "S-1-5-21-" + "-".join(str(int.from_bytes(os.urandom(4), "little")) for _ in range(4))
    directory = Path.cwd() / "service"
    (Path.cwd() / "parent-only").write_bytes(b"private")
    private_directory(directory, owner, identity)
    # Start with the final primary token. A separate low-integrity thread token
    # permits only the trusted bootstrap to load the runtime and Windows DLLs.
    locked = restricted(token, [identity, "S-1-5-12"])
    startup = restricted(token, [identity, owner, token_sid(token, True), "S-1-1-0", "S-1-5-11",
                                 "S-1-5-32-545", "S-1-5-4", "S-1-5-12"])
    initial_thread = HANDLE()
    check(api(security, "DuplicateToken", BOOL, HANDLE, DWORD, PTR)(startup, 2, ref(initial_thread)))
    job = private_job()
    handles = [api(kernel, "GetStdHandle", HANDLE, DWORD)(index) for index in (-10, -11, -12)]
    for handle in handles:
        check(api(kernel, "SetHandleInformation", BOOL, HANDLE, DWORD, DWORD)(handle, 1, 1))
    info = Startup(cb=104, flags=0x100, stdin=handles[0], stdout=handles[1], stderr=handles[2])
    process = ProcessInfo()
    worker = Path(sys.executable).parents[1] / "worker.py"
    args = [sys.executable, "-I", "-B", "-S", "-u", "-X", "utf8", str(worker)]
    if sys.argv[1:] == ["--check"]:
        args.append("--check")
    cmd = c.create_unicode_buffer(subprocess.list2cmdline(args))
    # libuv may supply PATH and logon variables even when the caller passes a
    # minimal environment. Build the application environment from scratch.
    for key in tuple(os.environ):
        if key not in {"SYSTEMROOT", "WINDIR"}:
            del os.environ[key]
    for key in ("TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
                "ProgramData", "ALLUSERSPROFILE", "PUBLIC", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"):
        os.environ[key] = str(directory)
    os.environ["HOMEDRIVE"], os.environ["HOMEPATH"] = os.path.splitdrive(directory)
    create = api(security, "CreateProcessAsUserW", BOOL, HANDLE, STRING, STRING, PTR, PTR,
                 BOOL, DWORD, PTR, STRING, PTR, PTR)
    # CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS | CREATE_SUSPENDED
    check(create(locked, sys.executable, cmd, None, None, True, 0x08004004, None,
                 str(directory), ref(info), ref(process)))
    try:
        check(api(kernel, "AssignProcessToJobObject", BOOL, HANDLE, HANDLE)(job, process.process))
        check(api(security, "SetThreadToken", BOOL, PTR, HANDLE)(ref(HANDLE(process.thread)), initial_thread))
        if api(kernel, "ResumeThread", DWORD, HANDLE)(process.thread) != 1:
            raise RuntimeError("worker start")
        if api(kernel, "WaitForSingleObject", DWORD, HANDLE, DWORD)(process.process, 0xffffffff) != 0:
            raise RuntimeError("worker wait")
        result = DWORD()
        check(api(kernel, "GetExitCodeProcess", BOOL, HANDLE, PTR)(process.process, ref(result)))
        return 0 if result.value == 0 else 1
    finally:
        api(kernel, "TerminateProcess", BOOL, HANDLE, DWORD)(process.process, 125)
        close(job)
        close(process.thread)
        close(process.process)


def keep_standard_library():
    # Retain one read-only handle to the packaged zip. The final token cannot
    # reopen the extension directory. No runtime copy or extra filesystem ACL.
    root = Path(sys.executable).parents[1] / "lib/python313.zip"
    archive = zipfile.ZipFile(root)
    loaders = importlib.machinery

    class Source(loaders.SourceFileLoader):
        def get_data(self, path):
            return archive.read(Path(path).relative_to(root).as_posix())

    class Bytecode(loaders.SourcelessFileLoader):
        def get_data(self, path):
            return archive.read(Path(path).relative_to(root).as_posix())

    class StandardLibrary:
        def find_spec(self, fullname, path, target=None):
            name = fullname.replace(".", "/")
            package = name + "/__init__.py" in archive.NameToInfo
            name += "/__init__.py" if package else ".py"
            if name not in archive.NameToInfo:
                return None
            loader = Source
            if name + "c" in archive.NameToInfo:
                name += "c"
                loader = Bytecode
            location = str(root / name)
            return importlib.util.spec_from_file_location(fullname, location, loader=loader(fullname, location))

    sys.meta_path.insert(sys.meta_path.index(loaders.PathFinder), StandardLibrary())
    for name in ("_ssl", "_hashlib", "_bz2", "_lzma", "_decimal", "_uuid", "_queue",
                 "_zoneinfo", "_elementtree", "unicodedata", "pyexpat"):
        importlib.import_module(name)


def lockdown():
    keep_standard_library()
    token = process_token()
    check(api(security, "RevertToSelf", BOOL)())
    check(api(security, "IsTokenRestricted", BOOL, HANDLE)(token))
    close(token)
    active = BOOL()
    check(api(kernel, "IsProcessInJob", BOOL, HANDLE, HANDLE, PTR)(-1, None, ref(active)))
    if not active.value or not kernel.GetErrorMode() & 2:
        raise RuntimeError("isolation job")
    try:
        (Path.cwd().parent / "parent-only").read_bytes()
    except PermissionError:
        pass
    else:
        raise RuntimeError("isolation directory")
    for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
        try:
            socket.socket(socket.AF_INET, kind).close()
        except OSError as error:
            if error.winerror in (10013, 10106):
                continue
        raise RuntimeError("isolation network")


if __name__ == "__main__":
    try:
        sys.exit(supervise())
    except Exception:
        print('{"type":"fatal","error":"isolation windows"}', flush=True)
        sys.exit(1)
