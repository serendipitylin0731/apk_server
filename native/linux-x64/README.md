# Linux service isolation

The Linux x64 build combines `no-crash-dump.c` and `service-sandbox.c` into
`dist/python/guard.so`. The extension passes the library to its own CPython
child through an inherited file descriptor. It does not modify system core
settings, WSL swap, other processes or the shell environment.

The library disables core dumps in its constructor. This also protects WSL
hosts with a piped core handler. Before the bootstrap reads any APK payload
it checks dump protection, sets resource limits and enters Landlock and seccomp
restrictions. A failed isolation check stops the worker. Only the runtime
library and the private session directory are readable. The worker can create
files only under its session directory, cannot launch processes or create
sockets and exits when its parent dies. The extension mediates specific data
requests and removes the session directory after exit.

## Building

Linux release builds use Python 3.11 or later, a C compiler and Linux headers
with Landlock ABI 3. Run `npm run compile` to build TypeScript and the packaged
interpreter. The builder verifies the pinned Python distribution and notice
archive before use. Set `APK_PREVIEW_BUILD_CACHE` to reuse verified downloads
across source trees. Only the builder needs these tools.

`npm run package` verifies the VSIX entry, executable permissions, isolated
interpreter and an offline application fixture from the unpacked installer.
The prebuilt `libapk-preview-nodump.so` in this directory is for maintainer
test processes. It is not shipped separately.

[Linux dumpability](https://man7.org/linux/man-pages/man2/PR_SET_DUMPABLE.2const.html)
and [piped core handlers](https://man7.org/linux/man-pages/man5/core.5.html)
describe the core dump behavior. The kernel documentation covers
[Landlock](https://docs.kernel.org/userspace-api/landlock.html) and
[seccomp](https://docs.kernel.org/userspace-api/seccomp_filter.html).
