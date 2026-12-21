"""Precompile only the standard library modules on the service startup path."""

import importlib.util
import marshal
from pathlib import Path
import runpy
import sys
import zipfile


runtime = Path(sys.argv[1])
library = runtime / "lib/python313.zip"
runpy.run_path(str(runtime / "worker.py"))
modules = {Path(module.__file__) for module in tuple(sys.modules.values())
           if getattr(module, "__file__", None)}
with zipfile.ZipFile(library, "a") as archive:
    for file in sorted(modules):
        if file.suffix != ".py" or not file.is_relative_to(library):
            continue
        name = file.relative_to(library).as_posix()
        source = archive.read(name)
        # PEP 552 unchecked hash. The archive is immutable at runtime.
        header = importlib.util.MAGIC_NUMBER + (1).to_bytes(4, "little") + importlib.util.source_hash(source)
        code = compile(source, name, "exec", dont_inherit=True)
        archive.writestr(zipfile.ZipInfo(name + "c"), header + marshal.dumps(code))
