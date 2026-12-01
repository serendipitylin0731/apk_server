"""Rebuild the tiny ABI fixture on Linux with GNU as/objcopy/ld; no SDK needed."""
from pathlib import Path
import struct
import subprocess
import tempfile

directory = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix='apk-jump-abi-build-') as temporary:
    work = Path(temporary)
    # An import library only. This placeholder DLL is never copied or executed.
    (work / 'kernel.s').write_text('.text\n.global ExitProcess\nExitProcess: ret\n')
    (work / 'kernel.def').write_text('LIBRARY KERNEL32.dll\nEXPORTS\n ExitProcess\n')
    commands = [
        ['as', '--64', '-o', str(work / 'kernel.o'), str(work / 'kernel.s')],
        ['objcopy', '-O', 'pe-x86-64', str(work / 'kernel.o'), str(work / 'kernel.obj')],
        ['ld', '-mi386pep', '--dll', '-e', 'ExitProcess', '--out-implib', str(work / 'libkernel32.a'), '-o', str(work / 'KERNEL32.dll'), str(work / 'kernel.obj'), str(work / 'kernel.def')],
        ['as', '--64', '-o', str(work / 'harness.o'), str(directory / 'windows-jump-abi.s')],
        ['objcopy', '-O', 'pe-x86-64', str(work / 'harness.o'), str(work / 'harness.obj')]
    ]
    for command in commands:
        subprocess.run(command, check=True)
    # BFD's ELF -> COFF conversion labels PC32 as ADDR32. Correct this single
    # RIP-relative import relocation before linking the Windows executable.
    obj = bytearray((work / 'harness.obj').read_bytes())
    for i in range(struct.unpack_from('<H', obj, 2)[0]):
        section = 20 + i * 40
        position = struct.unpack_from('<I', obj, section + 24)[0]
        for j in range(struct.unpack_from('<H', obj, section + 32)[0]):
            relocation = position + j * 10
            assert struct.unpack_from('<H', obj, relocation + 8)[0] == 2
            struct.pack_into('<H', obj, relocation + 8, 4)
    (work / 'harness.obj').write_bytes(obj)
    subprocess.run(['ld', '-mi386pep', '-e', 'entry', '--subsystem', 'console', '--no-insert-timestamp', '--disable-dynamicbase', '--strip-all', '-o', str(work / 'jump-abi.exe'), str(work / 'harness.obj'), str(work / 'libkernel32.a')], check=True)
    (directory / 'windows-jump-abi.hex').write_text((work / 'jump-abi.exe').read_bytes().hex() + '\n')
