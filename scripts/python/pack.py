"""Package the Linux and Windows runtimes with a shared standard library."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile


ROOT = Path(__file__).resolve().parents[2]
VERSION = "3.13.18"
BUILD = "20261215"
FILENAME = f"cpython-{VERSION}%2B{BUILD}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
URL = f"https://github.com/astral-sh/python-build-standalone/releases/download/{BUILD}/{FILENAME}"
SHA256 = "ff74eb4cbfedf13968cb04545b4626bbcd1c05bf976f7dbaa625cb5143ef44b7"
WINDOWS_URL = URL.replace("unknown-linux-gnu", "pc-windows-msvc")
WINDOWS_SHA256 = "8eeb270d51cc9cd544cb6c314719f170b251859b61016ec7915494d016ef5932"
NOTICES = f"https://codeload.github.com/astral-sh/python-build-standalone/tar.gz/refs/tags/{BUILD}"
NOTICES_SHA256 = "05b0f102c23732e11ebeab2a65e5e16c378cd786eaf59c4337772ec15f023fb0"
LIB = "python/lib/python3.13/"


def verified(file, digest):
    if not file.is_file():
        return False
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == digest


def archive(name, url, digest, cache_variable="APK_PREVIEW_BUILD_CACHE"):
    # Only the release builder downloads Python. Product installs are offline.
    cache = Path(os.environ.get(cache_variable) or os.environ.get("APK_PREVIEW_BUILD_CACHE", ROOT / ".apk_server" / "build"))
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / name
    if not verified(target, digest):
        with tempfile.TemporaryDirectory(dir=cache) as staging:
            temp = Path(staging) / "runtime.tar.gz"
            with urllib.request.urlopen(url, timeout=60) as source, temp.open("wb") as output:
                while chunk := source.read(128 * 1024):
                    output.write(chunk)
                    if output.tell() > 32 * 1024**2:
                        raise ValueError("CPython archive exceeded the expected size")
            if not verified(temp, digest):
                raise ValueError("CPython archive SHA-256 mismatch")
            temp.replace(target)
    return target


def package_windows(target):
    source = archive(f"python-{VERSION}-win.tar.gz", WINDOWS_URL, WINDOWS_SHA256, "APK_PREVIEW_WINDOWS_BUILD_CACHE")
    windows = target / "windows"
    (windows / "DLLs").mkdir(parents=True)
    files = set(json.loads(Path(__file__).with_name("windows-files.json").read_text()))
    with tarfile.open(source, "r|gz") as tar:
        for item in tar:
            name = item.name.removeprefix("python/")
            if item.isfile() and name in files:
                with (windows / name).open("xb") as output:
                    shutil.copyfileobj(tar.extractfile(item), output)
                files.remove(name)
    if files:
        raise ValueError(f"Windows runtime is incomplete: {sorted(files)}")
    (windows / "python313._pth").write_bytes(b"..\\lib\\python313.zip\r\nDLLs\r\n.\r\n")
    shutil.copyfile(Path(__file__).with_name("win_sandbox.py"), windows / "win_sandbox.py")


def package_python(target):
    source = archive(f"python-{VERSION}.tar.gz", URL, SHA256)
    executable = target / "bin" / "python3.13"
    dynamic = target / "lib" / "python3.13" / "lib-dynload"
    executable.parent.mkdir(parents=True)
    dynamic.mkdir(parents=True)
    with tarfile.open(source, "r|gz") as tar, zipfile.ZipFile(target / "lib" / "python313.zip", "w") as stdlib:
        for item in tar:
            if not item.isfile():
                continue
            if item.name == "python/bin/python3.13":
                with executable.open("wb") as file:
                    shutil.copyfileobj(tar.extractfile(item), file)
                executable.chmod(0o755)
            elif item.name == LIB + "LICENSE.txt":
                (target / "LICENSE.txt").write_bytes(tar.extractfile(item).read())
            elif item.name.startswith(LIB):
                name = item.name[len(LIB):]
                if name.split("/")[0] in {"test", "idlelib", "tkinter", "turtledemo", "ensurepip", "site-packages"}:
                    continue
                if name.endswith(".py"):
                    stdlib.writestr(zipfile.ZipInfo(name), tar.extractfile(item).read())
                elif name.startswith("lib-dynload/") and name.endswith(".so"):
                    module = Path(name).name.split(".")[0]
                    if module not in {"_dbm", "_tkinter", "_curses", "_curses_panel", "readline", "_sqlite3", "_xxtestfuzz"}:
                        (dynamic / Path(name).name).write_bytes(tar.extractfile(item).read())
    notices = archive(f"notices-{BUILD}.tar.gz", NOTICES, NOTICES_SHA256)
    with tarfile.open(notices, "r|gz") as tar, (target / "NOTICES.txt").open("wb") as out:
        out.write(b"Third-party notices for the upstream distribution. Some modules are omitted.\n")
        for item in tar:
            if item.isfile() and item.name.split("/")[-1].startswith("LICENSE."):
                out.write(b"\n" + item.name.encode() + b"\n\n" + tar.extractfile(item).read())
    (target / "SOURCE.txt").write_text(
        f"CPython {VERSION} from python-build-standalone\n{URL}\nSHA-256 {SHA256}\n"
        f"{WINDOWS_URL}\nSHA-256 {WINDOWS_SHA256}\n"
        f"Distribution notices: {NOTICES}\nSHA-256 {NOTICES_SHA256}\n"
        "The standard library is repackaged for APK Preview with precompiled startup modules.\n"
    )


def main():
    destination = ROOT / "dist" / "python"
    destination.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        runtime = Path(temp) / "python"
        package_python(runtime)
        package_windows(runtime)
        subprocess.run([
            "cc", "-std=c11", "-O2", "-fPIC", "-shared", "-s", "-fno-ident",
            "-Wl,-z,relro,-z,now,-z,noexecstack,--build-id=none",
            str(ROOT / "native/linux-x64/no-crash-dump.c"),
            str(ROOT / "native/linux-x64/service-sandbox.c"),
            "-o", str(runtime / "guard.so"),
        ], check=True)
        shutil.copyfile(Path(__file__).with_name("worker.py"), runtime / "worker.py")
        with (runtime / "guard.so").open("rb") as guard:
            subprocess.run([
                runtime / "bin/python3.13", "-I", "-B", "-S", Path(__file__).with_name("precompile.py"), runtime,
            ], check=True, pass_fds=(guard.fileno(),), cwd=temp, env={
                "LD_PRELOAD": f"/proc/self/fd/{guard.fileno()}", "LC_ALL": "C.UTF-8", "TMPDIR": temp,
            })
        if destination.exists():
            shutil.rmtree(destination)
        runtime.replace(destination)


if __name__ == "__main__":
    main()
