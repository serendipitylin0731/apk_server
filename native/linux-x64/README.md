# Linux native dump protection

This MIT-licensed library is supplied with the extension. It calls
`prctl(PR_SET_DUMPABLE, 0)` before a managed native tool starts and prevents the
tool from re-enabling that flag through `prctl`. It applies only to children
started with the extension's private environment; it does not change system
core settings, WSL configuration or other applications.

This matters on WSL: piped kernel core handlers ignore `ulimit -c 0` and can
write large process dumps into the Windows C drive, even when the emulator and
workspace are on another drive.

The prebuilt x86-64 library is checked by SHA-256 before it is copied to the
extension's private Android state directory. Its required glibc versions are 2.2.5 and 2.3.4, below the Android
SDK's supported Linux baseline. Users do not need a compiler. To rebuild as a
maintainer, compile to a temporary file, atomically rename it, and update the
checksum in `src/linux-guard.ts`:

```sh
cc -shared -fPIC -Os -s -fno-ident -fno-stack-protector \
  -Wl,-z,relro,-z,now,-z,noexecstack -Wl,--build-id=none \
  -o native/linux-x64/libapk-preview-nodump.so.new native/linux-x64/no-crash-dump.c
mv native/linux-x64/libapk-preview-nodump.so.new native/linux-x64/libapk-preview-nodump.so
sha256sum native/linux-x64/libapk-preview-nodump.so
```

The native regression first checks that dumping is disabled, attempts to
re-enable it, checks again, execs itself and repeats those checks. Only then
does it raise a fatal signal. An unloaded guard exits without raising the
signal, so the regression cannot deliberately create an unprotected dump.

References: [Linux dumpability](https://man7.org/linux/man-pages/man2/PR_SET_DUMPABLE.2const.html),
[piped core handlers](https://man7.org/linux/man-pages/man5/core.5.html).
